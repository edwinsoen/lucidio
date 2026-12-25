import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Server } from 'node:http';
import sharp from 'sharp';
import { createApp } from '../app.js';
import { JobStore } from '../jobs.js';
import { supportedReferenceIntentsForModel, validateGenerateRequest } from '../generationValidation.js';
import { assertContentTypeMatchesKey, contentTypeForKey, createGenerationObjectKey, createReferenceObjectKey, isUploadedReferenceKey, validateObjectKey } from '../mediaKeys.js';
import { loadModelCatalog } from '../modelCatalog.js';
import { ProviderConfigError, endpointIdForModel, hasConfiguredEndpointMapping, type ProviderConfig } from '../providerConfig.js';
import { BytePlusImageAdapter } from '../provider/byteplusImageAdapter.js';
import { BytePlusVideoAdapter } from '../provider/byteplusVideoAdapter.js';
import { ImageProviderError, type ImageGenerationAdapter } from '../provider/imageAdapter.js';
import { VideoProviderError, type VideoGenerationAdapter } from '../provider/videoAdapter.js';
import { InvalidMediaError, type VideoPreprocessor } from '../provider/videoPreprocessing.js';
import { BytePlusTosStorageAdapter } from '../storage/byteplusTosStorage.js';
import type { GetObjectInput, ObjectStorageAdapter, PresignGetInput, PutObjectInput } from '../storage/storageAdapter.js';
import { HttpStatusError, type RetryPolicy } from '../retry.js';

const catalog = loadModelCatalog();
const imageModel = catalog.models.find((model) => model.id === 'seedream-5-0-lite-260128')!;
const videoModel = catalog.models.find((model) => model.modality === 'video')!;
const testLogger = { info() {}, warn() {}, error() {} };
const fastRetryPolicy: RetryPolicy = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5, factor: 2, jitter: 0 };
const noRetryPolicy: RetryPolicy = { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 5, factor: 2, jitter: 0 };

function createTestApp(deps: Parameters<typeof createApp>[0] = {}) {
  return createApp({ auth: { loadConfig: () => ({ enabled: false, trustProxy: false }) }, ...deps });
}

function testConfig(options: { includeVideo?: boolean; includeGemini?: boolean; includeOpenRouter?: boolean } = {}): ProviderConfig {
  const configuredModels = catalog.models.filter((model) => model.provider === 'byteplus' && (model.modality === 'image' || (options.includeVideo && model.modality === 'video')));
  return {
    providers: {
      byteplus: { modelArk: { baseUrl: 'https://example.test', apiKeyEnv: 'BYTEPLUS_MODELARK_API_KEY', modelEndpointIds: Object.fromEntries(configuredModels.map((model) => [model.id, `endpoint-${model.id}`])) } },
      ...(options.includeGemini ? { gemini: { baseUrl: 'https://gen.example.test', apiKeyEnv: 'TEST_GEMINI_API_KEY' } } : {}),
      ...(options.includeOpenRouter ? { openrouter: { baseUrl: 'https://openrouter.example.test', apiKeyEnv: 'TEST_OPENROUTER_API_KEY' } } : {})
    },
    storage: { provider: 'byteplus-tos', byteplusTos: { endpoint: 'https://tos.example.test', region: 'test-region', bucket: 'lucidio-test', accessKeyIdEnv: 'BYTEPLUS_TOS_ACCESS_KEY_ID', secretAccessKeyEnv: 'BYTEPLUS_TOS_SECRET_ACCESS_KEY', keyPrefix: 'generations', presignTtlSeconds: 900 } }
  };
}

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'image',
    modelId: imageModel.id,
    prompt: 'A luminous studio product photo',
    ratio: imageModel.capabilities.aspectRatios?.[0] ?? '1:1',
    res: imageModel.capabilities.resolutions?.[0] ?? '2K',
    length: 5,
    fps: 24,
    camera: false,
    audio: false,
    guidance: 7,
    seed: '',
    params: {},
    references: [],
    projectId: 'p1',
    sceneId: 'sc1',
    ...overrides
  };
}

function videoPayload(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'video',
    modelId: videoModel.id,
    prompt: 'A cinematic video of luminous glass moving through a studio',
    ratio: videoModel.capabilities.aspectRatios?.[0] ?? 'adaptive',
    res: videoModel.capabilities.resolutions?.[0] ?? '720p',
    length: 5,
    fps: videoModel.capabilities.frameRates?.[0] ?? 24,
    camera: false,
    audio: true,
    guidance: 7,
    seed: '',
    params: {},
    references: [],
    projectId: 'p1',
    sceneId: 'sc1',
    ...overrides
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('provider config', () => {
  it('detects configured endpoint mappings without requiring every catalog model to be configured', () => {
    const cfg = testConfig();
    const imageModels = catalog.models.filter((model) => model.modality === 'image');
    const otherImageModels = imageModels.filter((model) => model.id !== imageModel.id);
    for (const model of otherImageModels) cfg.providers.byteplus!.modelArk.modelEndpointIds[model.id] = 'BYTEPLUS_ACCOUNT_ENDPOINT_ID_PLACEHOLDER';
    assert.equal(hasConfiguredEndpointMapping(cfg, imageModel.id), true);
    assert.equal(endpointIdForModel(cfg, imageModel.id), `endpoint-${imageModel.id}`);
    assert.equal(hasConfiguredEndpointMapping(cfg, otherImageModels[0]?.id ?? imageModel.id), otherImageModels.length === 0);
  });

  it('fails safely for missing endpoint mapping', () => {
    const cfg = testConfig();
    cfg.providers.byteplus!.modelArk.modelEndpointIds[imageModel.id] = 'BYTEPLUS_ACCOUNT_ENDPOINT_ID_PLACEHOLDER';
    assert.throws(() => endpointIdForModel(cfg, imageModel.id), ProviderConfigError);
  });
});

describe('request validation', () => {
  it('accepts a catalog-backed BytePlus image request', () => {
    const result = validateGenerateRequest(validPayload(), catalog);
    assert.equal(result.model.id, imageModel.id);
    assert.equal(result.providerParams.response_format, 'b64_json');
    assert.equal(result.providerParams.sequential_image_generation, 'disabled');
    assert.match(String(result.providerParams.size), /^\d+x\d+$/);
  });

  it('omits sequential_image_generation for BytePlus image models that do not declare it (e.g. Seedream 5.0 Pro)', () => {
    const seedream5Pro = catalog.models.find((model) => model.id === 'dola-seedream-5-0-pro-260628');
    assert(seedream5Pro, 'expected current Seedream 5.0 Pro to be present in the catalog');
    assert.equal(seedream5Pro!.parameters.some((param) => param.name === 'sequential_image_generation'), false);
    const result = validateGenerateRequest(validPayload({ modelId: seedream5Pro!.id, ratio: seedream5Pro!.capabilities.aspectRatios?.[0], res: seedream5Pro!.capabilities.resolutions?.[0] }), catalog);
    assert.equal('sequential_image_generation' in result.providerParams, false);
  });

  it('uses BytePlus Dola Seedream 5.5/Pro/Flash sizes, enforces PNG for transparent background, and limits Flash to standard prompt optimization', () => {
    assert.equal(catalog.models[0]?.id, 'dola-seedream-5-5-261028');
    for (const id of ['dola-seedream-5-5-261028', 'dola-seedream-5-0-pro-260628', 'dola-seedream-5-0-flash-260915']) {
      const model = catalog.models.find((entry) => entry.id === id);
      assert(model, `expected ${id} to be present in the catalog`);
      assert.deepEqual(model.capabilities.resolutions, ['1K', '1.5K', '2K']);
      assert.equal(model.capabilities.maxReferenceImages, 10);
      const result = validateGenerateRequest(validPayload({ modelId: id, ratio: '16:9', res: '1.5K' }), catalog);
      assert.equal(result.providerParams.size, '2048x1152');
      assert.equal('sequential_image_generation' in result.providerParams, false);
    }
    const seedream55 = catalog.models.find((entry) => entry.id === 'dola-seedream-5-5-261028')!;
    const transparent = validateGenerateRequest(validPayload({ modelId: seedream55.id, ratio: '1:1', res: '2K', params: { background: 'transparent' } }), catalog);
    assert.equal(transparent.providerParams.background, 'transparent');
    assert.equal(transparent.providerParams.output_format, 'png');
    assert.throws(() => validateGenerateRequest(validPayload({ modelId: seedream55.id, ratio: '1:1', res: '2K', params: { background: 'transparent', output_format: 'jpeg' } }), catalog), /Transparent background requires PNG output/);

    const flash = catalog.models.find((entry) => entry.id === 'dola-seedream-5-0-flash-260915');
    assert.equal(flash?.parameters.some((param) => param.name === 'optimize_prompt_options.mode'), false);
    assert.throws(() => validateGenerateRequest(validPayload({ modelId: flash!.id, ratio: '1:1', res: '1K', params: { 'optimize_prompt_options.mode': 'fast' } }), catalog), /Unsupported parameter/);
  });

  it('maps Seedream 5 Lite 2K aspect-ratio sizes to BytePlus recommended dimensions', () => {
    const seedream5Lite = catalog.models.find((model) => model.id === 'seedream-5-0-lite-260128') ?? imageModel;
    const result = validateGenerateRequest(validPayload({ modelId: seedream5Lite.id, ratio: '4:3', res: '2K' }), catalog);
    const [width, height] = String(result.providerParams.size).split('x').map((part) => Number(part));
    assert.equal(result.providerParams.size, '2304x1728');
    assert.equal(Number.isFinite(width), true);
    assert.equal(Number.isFinite(height), true);
    assert(width * height >= 3_686_400);
    assert(Math.abs(width / height - 4 / 3) < 0.01);
  });

  it('rejects unsupported image params and malformed image references before provider calls', () => {
    assert.throws(() => validateGenerateRequest(validPayload({ params: { unsupported: true } }), catalog), /Unsupported parameter/);
    assert.throws(() => validateGenerateRequest(validPayload({ params: { response_format: 'url' } }), catalog), /Unsupported parameter/);
    assert.throws(() => validateGenerateRequest(validPayload({ params: { sequential_image_generation: 'auto' } }), catalog), /Sequential image generation/);
    assert.throws(() => validateGenerateRequest(validPayload({ params: { 'sequential_image_generation_options.max_images': 2 } }), catalog), /Multiple output images/);
    assert.throws(() => validateGenerateRequest(validPayload({ references: [{ id: 'g1' }] }), catalog), /Invalid request/);
    assert.throws(() => validateGenerateRequest(validPayload({ references: Array.from({ length: 99 }, (_, index) => ({ id: `g${index}`, media: { provider: 'byteplus-tos', key: 'generations/job_1/0123456789abcdef01234567-gen_1.png', contentType: 'image/png', size: 1, createdAt: new Date().toISOString() } })) }), catalog), /Too many references/);
  });

  it('accepts uploaded image media only for BytePlus Seedream 5 image requests', () => {
    const key = createReferenceObjectKey('generations', 'image/png');
    const reference = { id: 'upload-1', intent: 'image_reference', media: { provider: 'byteplus-tos', key, contentType: 'image/png', size: 100, createdAt: new Date().toISOString(), kind: 'image', role: 'primary' } };
    assert.equal(isUploadedReferenceKey(key, 'generations'), true);
    assert.equal(validateGenerateRequest(validPayload({ references: [reference] }), catalog).references[0]?.media.key, key);
    assert.equal(validateGenerateRequest(validPayload({ modelId: 'dola-seedream-5-5-261028', ratio: '1:1', res: '2K', references: [reference] }), catalog).references[0]?.media.key, key);
    const olderModel = catalog.models.find((model) => model.family === 'seedream' && !model.id.includes('seedream-5-'));
    assert(olderModel);
    assert.throws(() => validateGenerateRequest(validPayload({ modelId: olderModel.id, ratio: olderModel.capabilities.aspectRatios?.[0], res: olderModel.capabilities.resolutions?.[0], references: [reference] }), catalog), /Unsupported uploaded reference/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [reference] }), catalog), /Unsupported uploaded reference/);
  });

  it('accepts catalog-backed BytePlus video requests and forces last-frame thumbnails', () => {
    const result = validateGenerateRequest(videoPayload({ references: [], params: { resolution: '480p', ratio: '1:1', duration: 4, generate_audio: false } }), catalog);
    assert.equal(result.model.id, videoModel.id);
    assert.equal(result.providerParams.return_last_frame, true);
    assert.equal(result.providerParams.resolution, videoModel.capabilities.resolutions?.[0]);
    assert.equal(result.providerParams.ratio, videoModel.capabilities.aspectRatios?.[0]);
    assert.equal(result.providerParams.duration, 5);
    if (videoModel.parameters.some((param) => param.name === 'generate_audio')) assert.equal(result.providerParams.generate_audio, true);
    assert.deepEqual(supportedReferenceIntentsForModel(videoModel), ['image_reference', 'first_frame', 'last_frame', 'source_video']);
  });

  it('maps camera motion to inverse camera_fixed and enforces frames step rules', () => {
    const cameraModel = catalog.models.find((model) => model.id === 'seedance-1-5-pro-251215') ?? videoModel;
    const framesModel = catalog.models.find((model) => model.id === 'seedance-1-0-pro-250528') ?? videoModel;
    const cameraResult = validateGenerateRequest(videoPayload({
      modelId: cameraModel.id,
      ratio: cameraModel.capabilities.aspectRatios?.[0] ?? 'adaptive',
      res: cameraModel.capabilities.resolutions?.[0] ?? '720p',
      length: cameraModel.capabilities.durationSeconds?.minimum ?? 5,
      camera: true,
      params: { camera_fixed: true }
    }), catalog);
    if (cameraModel.parameters.some((param) => param.name === 'camera_fixed')) assert.equal(cameraResult.providerParams.camera_fixed, false);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: framesModel.id,
      ratio: framesModel.capabilities.aspectRatios?.[0] ?? '16:9',
      res: framesModel.capabilities.resolutions?.[0] ?? '720p',
      length: framesModel.capabilities.durationSeconds?.minimum ?? 5,
      params: { frames: 30 }
    }), catalog), /Invalid parameter value/);
  });

  it('validates reference selection metadata instead of accepting arbitrary nested fields', () => {
    const result = validateGenerateRequest(videoPayload({ referenceSelections: [{ generationId: 'g1', intent: 'first_frame' }] }), catalog);
    assert.deepEqual(result.request.referenceSelections, [{ generationId: 'g1', intent: 'first_frame' }]);
    assert.throws(() => validateGenerateRequest(videoPayload({ referenceSelections: [{ generationId: 'g1', intent: 'first_frame', url: 'https://example.test/raw.png' }] }), catalog), /Invalid reference selections/);
    assert.throws(() => validateGenerateRequest(videoPayload({ referenceSelections: [{ generationId: 'g1', intent: 'unsupported' }] }), catalog), /Invalid reference intent/);
  });

  it('validates video reference intents and rejects unsupported/raw descriptors', () => {
    const imageKey = createGenerationObjectKey('generations', 'job_123', 'image_ref', 'image/png');
    const videoKey = createGenerationObjectKey('generations', 'job_123', 'video_ref', 'video/mp4');
    const imageMedia = { provider: 'byteplus-tos', key: imageKey, contentType: 'image/png', size: 1, createdAt: new Date().toISOString(), kind: 'image', role: 'primary' };
    const videoMedia = { provider: 'byteplus-tos', key: videoKey, contentType: 'video/mp4', size: 2, createdAt: new Date().toISOString(), kind: 'video', role: 'primary' };
    const thumbnail = { provider: 'byteplus-tos', key: createGenerationObjectKey('generations', 'job_123', 'thumb_ref', 'image/jpeg'), contentType: 'image/jpeg', size: 1, createdAt: new Date().toISOString(), kind: 'image', role: 'thumbnail' };

    const seedance25 = catalog.models.find((model) => model.id === 'dreamina-seedance-2-5-260628');
    assert(seedance25, 'expected Dreamina Seedance 2.5 to be present in the catalog');
    assert(seedance25.capabilities.aspectRatios?.includes('adaptive'));
    const seedance25FirstFrame = validateGenerateRequest(videoPayload({
      modelId: seedance25.id,
      ratio: '16:9',
      res: '720p',
      references: [{ id: 'g1v', intent: 'first_frame', media: videoMedia, thumbnail }]
    }), catalog);
    assert.equal(seedance25FirstFrame.providerParams.ratio, 'adaptive');

    assert.equal(validateGenerateRequest(videoPayload({ references: [{ id: 'g1', intent: 'first_frame', media: imageMedia }] }), catalog).references[0]?.intent, 'first_frame');
    assert.equal(validateGenerateRequest(videoPayload({ references: [{ id: 'g1v', intent: 'first_frame', media: videoMedia, thumbnail }] }), catalog).references[0]?.intent, 'first_frame');
    assert.equal(validateGenerateRequest(videoPayload({ references: [{ id: 'g2', intent: 'source_video', media: videoMedia }] }), catalog).references[0]?.intent, 'source_video');
    assert.deepEqual(
      validateGenerateRequest(videoPayload({
        references: [
          { id: 'g2a', intent: 'first_frame', media: imageMedia },
          { id: 'g2b', intent: 'last_frame', media: videoMedia, thumbnail }
        ]
      }), catalog).references.map((reference) => reference.intent),
      ['first_frame', 'last_frame']
    );

    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g3', media: imageMedia }] }), catalog), /Invalid reference intent/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g4', intent: 'source_video', media: imageMedia }] }), catalog), /Invalid reference media/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g4b', intent: 'first_frame', media: videoMedia }] }), catalog), /Invalid reference media/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g4d', intent: 'last_frame', media: videoMedia, thumbnail }] }), catalog), /Last frame requires a first frame/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g4e', intent: 'first_frame', media: imageMedia }, { id: 'g4f', intent: 'source_video', media: videoMedia }] }), catalog), /Incompatible reference combination/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g4g', intent: 'first_frame', media: imageMedia }, { id: 'g4h', intent: 'image_reference', media: imageMedia }] }), catalog), /Incompatible reference combination/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g4i', intent: 'first_frame', media: imageMedia }, { id: 'g4j', intent: 'first_frame', media: videoMedia, thumbnail }] }), catalog), /Invalid reference combination/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g5', intent: 'audio_reference', media: imageMedia }] }), catalog), /Unsupported reference intent/);
    assert.throws(() => validateGenerateRequest(videoPayload({ references: [{ id: 'g6', intent: 'image_reference', media: imageMedia, url: 'https://example.test/raw.png' }] }), catalog), /Invalid references/);
    assert.throws(() => validateGenerateRequest(videoPayload({ params: { return_last_frame: false } }), catalog), /Last-frame thumbnail/);
    assert.throws(() => validateGenerateRequest(videoPayload({ params: { content: [] } }), catalog), /Unsupported parameter/);
  });
});

describe('media key validation', () => {
  it('requires generated-media prefix, random token, safe ids, and supported image/video extensions', () => {
    const key = createGenerationObjectKey('generations', 'job_123', 'gen_456', 'image/png');
    assert.match(key, /^generations\/job_123\/[a-f0-9]{24}-gen_456\.png$/);
    assert.doesNotThrow(() => validateObjectKey(key, 'generations'));
    assert.equal(contentTypeForKey(key, 'generations'), 'image/png');

    const videoKey = createGenerationObjectKey('generations', 'job_123', 'gen_456', 'video/mp4');
    assert.match(videoKey, /^generations\/job_123\/[a-f0-9]{24}-gen_456\.mp4$/);
    assert.equal(contentTypeForKey(videoKey, 'generations'), 'video/mp4');
    assert.doesNotThrow(() => assertContentTypeMatchesKey(videoKey, 'video/mp4', 'generations'));
    assert.throws(() => assertContentTypeMatchesKey(videoKey, 'image/png', 'generations'), /does not match/);

    assert.throws(() => validateObjectKey('https://example.test/generations/job/a.png', 'generations'), /Invalid media key/);
    assert.throws(() => validateObjectKey('generations/job_123/notrandom-gen_456.png', 'generations'), /Invalid media key/);
    assert.throws(() => createGenerationObjectKey('generations', 'job_123', 'gen_456', 'text/plain'), /Unsupported media content type/);
  });
});

describe('adapter error context', () => {
  it('wraps ModelArk network failures with actionable context', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const failingFetch: typeof fetch = async () => { throw new TypeError('fetch failed'); };
    const adapter = new BytePlusImageAdapter({ baseUrl: 'https://ark.example.test/api/v3', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, failingFetch);
    await assert.rejects(
      adapter.generate({ model: imageModel, endpointId: 'ep-test', prompt: 'hello', params: {}, references: [] }),
      /BytePlus ModelArk request failed before HTTP response: fetch failed/
    );
  });

  it('does not force sequential_image_generation into the request body for models that do not declare it', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const seedream5Pro = catalog.models.find((model) => model.id === 'dola-seedream-5-0-pro-260628');
    assert(seedream5Pro, 'expected current Seedream 5.0 Pro to be present in the catalog');
    let sentBody: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_input, init) => {
      sentBody = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      return jsonResponse({ data: [{ b64_json: 'aGVsbG8=' }] });
    };
    const adapter = new BytePlusImageAdapter({ baseUrl: 'https://ark.example.test/api/v3', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl);
    await adapter.generate({ model: seedream5Pro!, endpointId: 'ep-test', prompt: 'hello', params: { response_format: 'b64_json', stream: false, size: '2048x2048' }, references: [] });
    assert.equal('sequential_image_generation' in sentBody, false);
  });

  it('stores PNG base64 responses from Seedream 5.0 Flash with the correct content type', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const flash = catalog.models.find((model) => model.id === 'dola-seedream-5-0-flash-260915');
    assert(flash);
    const fetchImpl: typeof fetch = async () => jsonResponse({ data: [{ b64_json: 'aGVsbG8=' }] });
    const adapter = new BytePlusImageAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl);
    const result = await adapter.generate({ model: flash, endpointId: 'ep-flash', prompt: 'hello', params: { output_format: 'png' }, references: [] });
    assert.equal(result.contentType, 'image/png');
  });

  it('throws sanitized ImageProviderError with usage when BytePlus image generation rejects a prompt', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const fetchImpl: typeof fetch = async () => jsonResponse({
      error: { message: 'Prompt blocked by safety policy. Request id: req_bp_img_1' },
      usage: { prompt_tokens: 12, total_tokens: 12 }
    }, 400);
    const adapter = new BytePlusImageAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl);
    await assert.rejects(
      adapter.generate({ model: imageModel, endpointId: 'ep-test', prompt: 'blocked', params: {}, references: [] }),
      (error: unknown) => error instanceof ImageProviderError
        && error.publicMessage === 'Prompt blocked by safety policy'
        && error.usage?.inputTokens === 12
        && error.usage?.totalTokens === 12
    );
  });

  it('wraps TOS upload network failures with actionable context', async () => {
    process.env.TEST_TOS_ACCESS_KEY_ID = 'test-ak';
    process.env.TEST_TOS_SECRET_ACCESS_KEY = 'test-sk';
    let requestedUrl = '';
    const failingFetch: typeof fetch = async (input) => {
      requestedUrl = String(input);
      throw new TypeError('fetch failed');
    };
    const storage = new BytePlusTosStorageAdapter({ endpoint: 'https://tos.example.test', region: 'test-region', bucket: 'lucidio-test', accessKeyIdEnv: 'TEST_TOS_ACCESS_KEY_ID', secretAccessKeyEnv: 'TEST_TOS_SECRET_ACCESS_KEY', keyPrefix: 'generations', presignTtlSeconds: 900 }, failingFetch);
    await assert.rejects(
      storage.putObject({ key: createGenerationObjectKey('generations', 'job_123', 'gen_456', 'image/png'), body: Buffer.from('image'), contentType: 'image/png' }),
      /BytePlus TOS upload request failed before HTTP response: fetch failed/
    );
    assert.equal(new URL(requestedUrl).host, 'lucidio-test.tos.example.test');
  });


  it('creates, polls, and downloads BytePlus video tasks with references and last-frame return', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({ url, method, body });
      if (url.endsWith('/api/v3/contents/generations/tasks') && method === 'POST') return jsonResponse({ id: 'task-1', status: 'running' });
      if (url.endsWith('/api/v3/contents/generations/tasks/task-1') && method === 'GET') return jsonResponse({ id: 'task-1', status: 'succeeded', output: { video_url: 'https://provider.example/video.mp4', last_frame_url: 'https://provider.example/last.jpg', duration: 5 } });
      if (url === 'https://provider.example/video.mp4') return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
      if (url === 'https://provider.example/last.jpg') return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });
    const result = await adapter.generate({
      model: videoModel,
      endpointId: 'endpoint-video',
      prompt: 'motion',
      params: { resolution: '720p', ratio: '16:9', return_last_frame: true },
      references: [
        { generationId: 'g1', intent: 'first_frame', url: 'https://signed.example/image.png', contentType: 'image/png', kind: 'image' },
        { generationId: 'g2', intent: 'source_video', url: 'https://signed.example/video.mp4', contentType: 'video/mp4', kind: 'video' },
        { generationId: 'g3', intent: 'image_reference', url: 'https://signed.example/ref.jpg', contentType: 'image/jpeg', kind: 'image' }
      ]
    });
    assert.equal(result.video.contentType, 'video/mp4');
    assert.equal(result.thumbnail.contentType, 'image/jpeg');
    assert.equal(result.providerTask.taskId, 'task-1');
    const createBody = requests.find((request) => request.method === 'POST')?.body;
    assert.equal(createBody?.model, 'endpoint-video');
    assert.equal(createBody?.ratio, 'adaptive');
    assert.equal(createBody?.return_last_frame, true);
    assert.deepEqual(createBody?.content, [
      { type: 'text', text: 'motion' },
      { type: 'image_url', image_url: { url: 'https://signed.example/image.png' }, role: 'first_frame' },
      { type: 'video_url', video_url: { url: 'https://signed.example/video.mp4' }, role: 'reference_video' },
      { type: 'image_url', image_url: { url: 'https://signed.example/ref.jpg' }, role: 'reference_image' }
    ]);
  });

  it('handles data-wrapped BytePlus video task snapshots and adapter cancellation', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const requests: Array<{ url: string; method: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({ url, method });
      if (url.endsWith('/api/v3/contents/generations/tasks') && method === 'POST') return jsonResponse({ data: { task_id: 'task-data', status: 'running' } });
      if (url.endsWith('/api/v3/contents/generations/tasks/task-data') && method === 'GET') return jsonResponse({ data: { task_id: 'task-data', status: 'succeeded', output: { video_url: 'https://provider.example/data-video.mp4', last_frame_url: 'https://provider.example/data-last.png', duration_seconds: 6 } } });
      if (url.endsWith('/api/v3/contents/generations/tasks/task-data') && method === 'DELETE') return new Response(null, { status: 204 });
      if (url === 'https://provider.example/data-video.mp4') return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
      if (url === 'https://provider.example/data-last.png') return new Response(Buffer.from('png'), { status: 200, headers: { 'content-type': 'image/png', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });
    const result = await adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] });
    assert.equal(result.providerTask.taskId, 'task-data');
    assert.equal(result.video.durationSeconds, 6);
    assert.equal(result.thumbnail.contentType, 'image/png');
    await adapter.cancel?.('task-data');
    assert(requests.some((request) => request.method === 'DELETE' && request.url.endsWith('/task-data')));
  });

  it('parses documented BytePlus video task content URLs', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-content', status: 'running' });
      if (url.endsWith('/api/v3/contents/generations/tasks/task-content') && init?.method === 'GET') return jsonResponse({ id: 'task-content', status: 'succeeded', content: { video_url: 'https://provider.example/content-video.mp4', last_frame_url: 'https://provider.example/content-last.webp', duration: 4 } });
      if (url === 'https://provider.example/content-video.mp4') return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
      if (url === 'https://provider.example/content-last.webp') return new Response(Buffer.from('webp'), { status: 200, headers: { 'content-type': 'image/webp', 'content-length': '4' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });

    const result = await adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] });

    assert.equal(result.providerTask.taskId, 'task-content');
    assert.equal(result.video.durationSeconds, 4);
    assert.equal(result.thumbnail.contentType, 'image/webp');
  });

  it('fails video adapter downloads safely on output size limits and redacts provider URLs', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-2', status: 'succeeded', output: { video_url: 'https://secret.example/video.mp4?token=abc', last_frame_url: 'https://secret.example/last.jpg?token=abc' } });
      if (url.startsWith('https://secret.example/video.mp4')) return new Response(Buffer.alloc(5), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '5' } });
      if (url.startsWith('https://secret.example/last.jpg')) return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { maxVideoBytes: 1, pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });
    await assert.rejects(
      adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }),
      /size limit/
    );
  });

  it('rejects oversized provider media while streaming when content-length is absent', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    let videoStreamCancelled = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-stream-limit', status: 'succeeded', output: { video_url: 'https://provider.example/stream.mp4', last_frame_url: 'https://provider.example/last.jpg' } });
      if (url === 'https://provider.example/stream.mp4') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.alloc(2));
            controller.enqueue(Buffer.alloc(2));
          },
          cancel() {
            videoStreamCancelled = true;
          }
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      if (url === 'https://provider.example/last.jpg') return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { maxVideoBytes: 3, pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });
    await assert.rejects(
      adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }),
      /size limit/
    );
    assert.equal(videoStreamCancelled, true);
  });

  it('rejects unsupported BytePlus thumbnail image content types instead of relabeling bytes', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-gif', status: 'succeeded', output: { video_url: 'https://provider.example/video.mp4', last_frame_url: 'https://provider.example/last.gif' } });
      if (url === 'https://provider.example/video.mp4') return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
      if (url === 'https://provider.example/last.gif') return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(Buffer.from('gif'));
          controller.close();
        }
      }), { status: 200, headers: { 'content-type': 'image/gif', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });
    await assert.rejects(
      adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }),
      /expected image\/jpeg, image\/png, or image\/webp/
    );
  });

  it('rejects provider media downloads without explicit content-type headers', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-missing-type', status: 'succeeded', output: { video_url: 'https://provider.example/video.mp4', last_frame_url: 'https://provider.example/last.jpg' } });
      if (url === 'https://provider.example/video.mp4') return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-length': '3' } });
      if (url === 'https://provider.example/last.jpg') return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000 });
    await assert.rejects(
      adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }),
      /content-type header/
    );
  });

  it('aborts timed-out provider media downloads', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    let videoDownloadAborted = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-timeout', status: 'succeeded', output: { video_url: 'https://provider.example/slow.mp4', last_frame_url: 'https://provider.example/last.jpg' } });
      if (url === 'https://provider.example/slow.mp4') return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          videoDownloadAborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
      if (url === 'https://provider.example/last.jpg') return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 5, retryPolicy: noRetryPolicy });
    await assert.rejects(
      adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }),
      /timed out/
    );
    assert.equal(videoDownloadAborted, true);
  });

  it('aborts timed-out provider media response bodies', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    let videoBodyCancelled = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-body-timeout', status: 'succeeded', output: { video_url: 'https://provider.example/body-stall.mp4', last_frame_url: 'https://provider.example/last.jpg' } });
      if (url === 'https://provider.example/body-stall.mp4') return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from('m'));
        },
        pull() {
          return new Promise<void>(() => {});
        },
        cancel() {
          videoBodyCancelled = true;
        }
      }), { status: 200, headers: { 'content-type': 'video/mp4' } });
      if (url === 'https://provider.example/last.jpg') return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, fetchImpl, { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 5, retryPolicy: noRetryPolicy });
    await assert.rejects(
      adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }),
      /timed out/
    );
    assert.equal(videoBodyCancelled, true);
  });

  it('aborts timed-out video task create and retrieve requests', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    let createAborted = false;
    const hangingCreate: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        createAborted = true;
        reject(new DOMException('aborted', 'AbortError'));
      }, { once: true });
    });
    const createAdapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, hangingCreate, { fetchTimeoutMs: 5, pollIntervalMs: 1, pollTimeoutMs: 100, retryPolicy: noRetryPolicy, pollRetryPolicy: noRetryPolicy });
    await assert.rejects(createAdapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }), /create timed out/);
    assert.equal(createAborted, true);

    let retrieveAborted = false;
    const hangingRetrieve: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') return jsonResponse({ id: 'task-retrieve-timeout', status: 'running' });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          retrieveAborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    };
    const retrieveAdapter = new BytePlusVideoAdapter({ baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} }, hangingRetrieve, { fetchTimeoutMs: 5, pollIntervalMs: 1, pollTimeoutMs: 100, retryPolicy: noRetryPolicy, pollRetryPolicy: noRetryPolicy });
    await assert.rejects(retrieveAdapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] }), /retrieve timed out/);
    assert.equal(retrieveAborted, true);
  });

  it('retries BytePlus video task creation on pre-connect ConnectTimeoutError without failing', async () => {
    process.env.TEST_MODELARK_API_KEY = 'test-key';
    let createAttempts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/v3/contents/generations/tasks') && init?.method === 'POST') {
        createAttempts += 1;
        if (createAttempts < 3) {
          const cause = Object.assign(
            new Error('Connect Timeout Error (attempted address: ark.ap-southeast.bytepluses.com:443, timeout: 10000ms)'),
            { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' }
          );
          throw new TypeError('fetch failed', { cause });
        }
        return jsonResponse({ id: 'task-after-connect-retry', status: 'succeeded', output: { video_url: 'https://provider.example/v.mp4', last_frame_url: 'https://provider.example/t.jpg' } });
      }
      if (url === 'https://provider.example/v.mp4') return new Response(Buffer.from('mp4'), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
      if (url === 'https://provider.example/t.jpg') return new Response(Buffer.from('jpg'), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': '3' } });
      return new Response('not found', { status: 404 });
    };
    const adapter = new BytePlusVideoAdapter(
      { baseUrl: 'https://ark.example.test', apiKeyEnv: 'TEST_MODELARK_API_KEY', modelEndpointIds: {} },
      fetchImpl,
      { pollIntervalMs: 1, pollTimeoutMs: 100, fetchTimeoutMs: 1000, retryPolicy: fastRetryPolicy, pollRetryPolicy: fastRetryPolicy, connectRetryPolicy: fastRetryPolicy }
    );
    const result = await adapter.generate({ model: videoModel, endpointId: 'endpoint-video', prompt: 'motion', params: {}, references: [] });
    assert.equal(createAttempts, 3);
    assert.equal(result.providerTask.taskId, 'task-after-connect-retry');
  });


  it('emits TOS presigned URLs with RFC3986 query encoding', async () => {
    process.env.TEST_TOS_ACCESS_KEY_ID = 'test-ak';
    process.env.TEST_TOS_SECRET_ACCESS_KEY = 'test-sk';
    const storage = new BytePlusTosStorageAdapter({ endpoint: 'https://tos.example.test', region: 'test-region', bucket: 'lucidio-test', accessKeyIdEnv: 'TEST_TOS_ACCESS_KEY_ID', secretAccessKeyEnv: 'TEST_TOS_SECRET_ACCESS_KEY', keyPrefix: 'generations', presignTtlSeconds: 900 });
    const signed = await storage.presignGet({ key: createGenerationObjectKey('generations', 'job_123', 'gen_456', 'image/png'), purpose: 'preview', filename: 'lucidio test.png', contentType: 'image/png' });
    assert.match(signed.url, /^https:\/\/lucidio-test\.tos\.example\.test\//);
    assert.match(signed.url, /\?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=/);
    assert.match(signed.url, /response-content-disposition=inline%3B%20filename%3D%22lucidio%20test\.png%22/);
    assert.doesNotMatch(signed.url, /\+/);
  });

  it('deletes generated TOS objects with signed DELETE requests', async () => {
    process.env.TEST_TOS_ACCESS_KEY_ID = 'test-ak';
    process.env.TEST_TOS_SECRET_ACCESS_KEY = 'test-sk';
    let requested: { url: string; method?: string; authorization?: string } | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requested = { url: String(input), method: init?.method, authorization: headers.get('authorization') ?? undefined };
      return new Response(null, { status: 204 });
    };
    const storage = new BytePlusTosStorageAdapter({ endpoint: 'https://tos.example.test', region: 'test-region', bucket: 'lucidio-test', accessKeyIdEnv: 'TEST_TOS_ACCESS_KEY_ID', secretAccessKeyEnv: 'TEST_TOS_SECRET_ACCESS_KEY', keyPrefix: 'generations', presignTtlSeconds: 900 }, fetchImpl);
    const key = createGenerationObjectKey('generations', 'job_123', 'gen_456', 'video/mp4');
    await storage.deleteObject(key);
    assert(requested);
    const deleteRequest = requested as { url: string; method?: string; authorization?: string };
    assert.equal(deleteRequest.method, 'DELETE');
    assert.equal(new URL(deleteRequest.url).host, 'lucidio-test.tos.example.test');
    assert.match(deleteRequest.authorization ?? '', /^AWS4-HMAC-SHA256 /);
  });
});

describe('generation routes', () => {
  let server: Server;
  let baseUrl: string;
  const calls: string[] = [];
  let providerFails = false;
  let storageFails = false;
  let lastProviderSize = '';
  const imageAdapter: ImageGenerationAdapter = {
    async generate(input) {
      calls.push(`generate:${input.endpointId}`);
      lastProviderSize = String(input.params.size ?? '');
      if (providerFails) throw new Error('mock provider failed');
      return { bytes: Buffer.from('fake image'), contentType: 'image/png' };
    }
  };
  const storageAdapter: ObjectStorageAdapter = {
    async putObject(input: PutObjectInput) {
      calls.push(`put:${input.key}`);
      if (storageFails) throw new Error('mock storage failed');
      return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
    },
    async presignGet(input: PresignGetInput) {
      calls.push(`presign:${input.purpose}:${input.key}`);
      return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
    },
    async getObject(input: GetObjectInput) {
      calls.push(`get:${input.key}`);
      return { body: Buffer.from('fake image'), contentType: input.contentType ?? 'image/png', size: 10 };
    }
  };

  before(async () => {
    const app = createTestApp({ catalog, config: testConfig(), imageAdapter, storageAdapter, logger: testLogger, production: false, retryPolicy: fastRetryPolicy, mediaRetryPolicy: fastRetryPolicy });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    const address = server.address();
    assert(address && typeof address === 'object');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  it('uploads a validated local image to TOS and rejects mismatched bytes and unsupported models', async () => {
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#6366f1' } }).png().toBuffer();
    const before = calls.length;
    const uploadUrl = `${baseUrl}/api/references/upload?modelId=${encodeURIComponent(imageModel.id)}`;
    const accepted = await fetch(uploadUrl, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: image });
    assert.equal(accepted.status, 201);
    const result = await accepted.json() as { media: { key: string; contentType: string; width: number; height: number } };
    assert.equal(isUploadedReferenceKey(result.media.key, 'generations'), true);
    assert.equal(result.media.contentType, 'image/png');
    assert.deepEqual([result.media.width, result.media.height], [32, 32]);
    assert(calls.slice(before).includes(`put:${result.media.key}`));

    const generation = await fetch(`${baseUrl}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validPayload({ references: [{ id: 'local-1', intent: 'image_reference', media: result.media }] })) });
    assert.equal(generation.status, 202);
    const queued = await generation.json() as { jobId: string };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const status = await (await fetch(`${baseUrl}/api/generate/${queued.jobId}/status`)).json() as { status: string };
      if (status.status === 'complete') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(calls.includes(`presign:preview:${result.media.key}`));

    const wrongType = await fetch(uploadUrl, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: image });
    assert.equal(wrongType.status, 400);
    const seedream55Upload = await fetch(`${baseUrl}/api/references/upload?modelId=dola-seedream-5-5-261028`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: image });
    assert.equal(seedream55Upload.status, 201);
    const olderModel = catalog.models.find((model) => model.family === 'seedream' && !model.id.includes('seedream-5-'))!;
    const unsupported = await fetch(`${baseUrl}/api/references/upload?modelId=${olderModel.id}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: image });
    assert.equal(unsupported.status, 400);
  });

  it('returns only configured image models when no video endpoint IDs are configured from /api/models', async () => {
    const cfg = testConfig();
    const imageModels = catalog.models.filter((model) => model.modality === 'image');
    for (const model of imageModels.filter((model) => model.id !== imageModel.id)) cfg.providers.byteplus!.modelArk.modelEndpointIds[model.id] = 'BYTEPLUS_ACCOUNT_ENDPOINT_ID_PLACEHOLDER';
    const app = createTestApp({ catalog, config: cfg, imageAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/models`);
    assert.equal(response.status, 200);
    const body = await response.json() as { count: number; models: Array<{ id: string; modality: string }> };
    assert.deepEqual(body.models.map((model) => model.id), [imageModel.id]);
    assert.equal(body.count, 1);
    assert(body.models.every((model) => model.modality === 'image'));
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('returns configured image and video models from /api/models', async () => {
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/models`);
    assert.equal(response.status, 200);
    const body = await response.json() as { count: number; models: Array<{ id: string; provider: string; modality: string; endpoint: string; capabilities: { referenceIntents?: string[] } }> };
    assert(body.models.some((model) => model.id === imageModel.id && model.modality === 'image'));
    assert(body.models.some((model) => model.id === videoModel.id && model.modality === 'video' && model.endpoint === '/api/v3/contents/generations/tasks'));
    assert.deepEqual(body.models.find((model) => model.id === videoModel.id)?.capabilities.referenceIntents, supportedReferenceIntentsForModel(videoModel));
    // testConfig configures only BytePlus endpoints (no gemini block), so Gemini models are excluded.
    assert.equal(body.count, catalog.models.filter((model) => model.provider === 'byteplus').length);
    assert(body.models.every((model) => model.provider === 'byteplus'));
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('exposes configured Gemini models (Nano Banana, Veo, Omni Flash) from /api/models', async () => {
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true, includeGemini: true }), imageAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/models`);
    const body = await response.json() as { count: number; models: Array<{ id: string; provider: string; modality: string; capabilities: { referenceIntents?: string[] } }> };
    const geminiIds = body.models.filter((model) => model.provider === 'gemini').map((model) => model.id);
    assert(geminiIds.includes('gemini-3-pro-image'));
    assert(geminiIds.includes('veo-3.1-generate-preview'));
    assert(geminiIds.includes('gemini-omni-flash-preview'));
    assert.equal(body.count, catalog.models.filter((model) => model.provider === 'byteplus' || model.provider === 'gemini').length);
    assert.equal(body.models.some((model) => model.provider === 'openrouter'), false);
    // Veo (image-to-video-first-and-last-frames) advertises derived reference intents.
    const veoCatalog = catalog.models.find((model) => model.id === 'veo-3.1-generate-preview')!;
    const veo = body.models.find((model) => model.id === 'veo-3.1-generate-preview');
    assert.deepEqual(veo?.capabilities.referenceIntents, supportedReferenceIntentsForModel(veoCatalog));
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('exposes configured OpenRouter video models from /api/models with derived referenceIntents', async () => {
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true, includeGemini: true, includeOpenRouter: true }), imageAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/models`);
    const body = await response.json() as { count: number; models: Array<{ id: string; provider: string; modality: string; endpoint: string; capabilities: { referenceIntents?: string[] } }> };
    assert.equal(body.count, catalog.models.length);
    const openRouterModels = body.models.filter((model) => model.provider === 'openrouter');
    assert.equal(openRouterModels.length, 24);

    const muse = body.models.find((model) => model.id === 'meta/muse-video-2');
    assert.ok(muse);
    assert.equal(muse.provider, 'openrouter');
    assert.equal(muse.endpoint, '/api/v1/videos');
    assert.deepEqual(muse.capabilities.referenceIntents, ['image_reference', 'source_video', 'audio_reference']);

    const wan = body.models.find((model) => model.id === 'alibaba/wan-3.0');
    assert.ok(wan);
    assert.equal(wan.provider, 'openrouter');
    assert.equal(wan.endpoint, '/api/v1/videos');
    assert.deepEqual(wan.capabilities.referenceIntents, ['image_reference', 'first_frame', 'last_frame', 'source_video', 'audio_reference']);

    const flux31 = body.models.find((model) => model.id === 'black-forest-labs/flux-3-1-video');
    assert.deepEqual(flux31?.capabilities.referenceIntents, ['image_reference', 'first_frame', 'source_video', 'audio_reference']);

    const veoOr = body.models.find((model) => model.id === 'google/veo-3.1');
    assert.deepEqual(veoOr?.capabilities.referenceIntents, ['image_reference', 'first_frame', 'last_frame']);

    // Frame-only models must not expose image_reference
    assert.deepEqual(body.models.find((m) => m.id === 'google/veo-3.1-lite')?.capabilities.referenceIntents, ['first_frame', 'last_frame']);
    assert.deepEqual(body.models.find((m) => m.id === 'minimax/hailuo-3-max')?.capabilities.referenceIntents, ['first_frame', 'last_frame']);
    assert.deepEqual(body.models.find((m) => m.id === 'runway/gen-4.5')?.capabilities.referenceIntents, ['first_frame']);
    assert.deepEqual(body.models.find((m) => m.id === 'black-forest-labs/flux-3-video')?.capabilities.referenceIntents, ['first_frame', 'last_frame', 'source_video']);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  const imgRef = (idx: number) => ({
    id: `img-${idx}`,
    intent: 'image_reference',
    media: {
      provider: 'byteplus-tos',
      key: `generations/job_1/0123456789abcdef01234567-img-${idx}.png`,
      contentType: 'image/png',
      size: 120,
      createdAt: new Date().toISOString()
    }
  });
  const vidRef = (idx: number, durationSeconds?: number) => ({
    id: `vid-${idx}`,
    intent: 'source_video',
    media: {
      provider: 'byteplus-tos',
      key: `generations/job_1/0123456789abcdef01234567-vid-${idx}.mp4`,
      contentType: 'video/mp4',
      size: 500,
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      createdAt: new Date().toISOString()
    }
  });
  const uploadedAudioRef = (idx: number, ext: 'wav' | 'mp3' = 'wav') => ({
    id: `aud-${idx}`,
    intent: 'audio_reference',
    media: {
      provider: 'byteplus-tos',
      key: `generations/reference/0123456789abcdef01234567-aud-${idx}.${ext}`,
      contentType: ext === 'wav' ? 'audio/wav' : 'audio/mpeg',
      size: 2048,
      createdAt: new Date().toISOString()
    }
  });

  it('validates OpenRouter Muse Video 2 and Wan 3.0 parameters and reference constraints', () => {

    // Muse Video 2: text-to-video, no BytePlus return_last_frame, no generate_audio param
    const museBasic = validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      length: 12,
      audio: true,
      params: { task: 'generate' }
    }), catalog);
    assert.equal(museBasic.model.provider, 'openrouter');
    assert.equal('return_last_frame' in museBasic.providerParams, false);
    assert.equal('generate_audio' in museBasic.providerParams, false);
    assert.equal(museBasic.providerParams.duration, 12);
    assert.equal(museBasic.providerParams.task, 'generate');

    // Muse Video 2 rejects first_frame / last_frame and requires exactly 1 source_video for edit/extend
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      references: [{ ...imgRef(1), intent: 'first_frame' }]
    }), catalog), /Unsupported reference intent/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      params: { task: 'edit' },
      references: [imgRef(1)]
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Source video required' && /exactly one source_video/.test((err as { details?: string }).details ?? ''));
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      params: { task: 'extend' },
      references: [vidRef(1), vidRef(2)]
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Source video required' && /exactly one source_video/.test((err as { details?: string }).details ?? ''));
    const museEdit = validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      params: { task: 'edit' },
      references: [vidRef(1), imgRef(1)]
    }), catalog);
    assert.equal(museEdit.references.length, 2);

    // Muse Video 2 extend mode: tail_5s + includeSourceAudio, audio references (uploaded WAV/MP3 + video-to-audio), caps & @Video1 guard
    const museExtend = validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      length: 10,
      prompt: 'The previous video is the input video. Continue seamlessly using @Image1 and @Audio1.',
      params: { task: 'extend' },
      extension: { sourceMode: 'tail_5s', includeSourceAudio: true },
      references: [
        vidRef(1),
        imgRef(1),
        uploadedAudioRef(1, 'wav'),
        { ...vidRef(2), intent: 'audio_reference' }
      ]
    }), catalog);
    assert.deepEqual(museExtend.extension, { sourceMode: 'tail_5s', includeSourceAudio: true });
    assert.equal(museExtend.references.length, 4);

    // Rejects extension options when task is not extend
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      params: { task: 'generate' },
      extension: { sourceMode: 'tail_5s', includeSourceAudio: true }
    }), catalog), /Unsupported extension options/);

    // Rejects includeSourceAudio with full_video
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      params: { task: 'extend' },
      extension: { sourceMode: 'full_video', includeSourceAudio: true },
      references: [vidRef(1)]
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Invalid extension options' && /tail_5s/.test((err as { details?: string }).details ?? ''));

    // Rejects image media as audio_reference
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      references: [{ ...imgRef(1), intent: 'audio_reference' }]
    }), catalog), /Invalid reference media/);

    // Rejects @Video1 tag in Muse Video 2 extend prompt, while allowing email addresses like foo@video1.com
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      prompt: 'Continue @Video1 smoothly.',
      params: { task: 'extend' },
      references: [vidRef(1)]
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Invalid extend prompt tag' && /the previous video/.test((err as { details?: string }).details ?? ''));

    assert.doesNotThrow(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      prompt: 'Show a business card reading contact@video1.com on the desk.',
      params: { task: 'extend' },
      references: [vidRef(1)]
    }), catalog));

    // Rejects zero-byte reference media size
    const zeroSizeAudio = uploadedAudioRef(1, 'wav');
    zeroSizeAudio.media.size = 0;
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      references: [zeroSizeAudio]
    }), catalog), /Invalid reference media/);

    // Enforces maxReferenceAudios=5 including source audio slot
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      params: { task: 'extend' },
      extension: { sourceMode: 'tail_5s', includeSourceAudio: true },
      references: [vidRef(1), ...Array.from({ length: 5 }, (_, idx) => uploadedAudioRef(idx, 'mp3'))]
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Too many audio references' && /at most 5 audio reference/.test((err as { details?: string }).details ?? ''));

    // Muse Video 2 caps image_reference at 20 and source_video at 5
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      references: Array.from({ length: 21 }, (_, idx) => imgRef(idx))
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Too many reference images' && /at most 20 reference image/.test((err as { details?: string }).details ?? ''));
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'meta/muse-video-2',
      ratio: '16:9',
      res: '720p',
      references: Array.from({ length: 6 }, (_, idx) => vidRef(idx))
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Too many reference videos' && /at most 5 reference video/.test((err as { details?: string }).details ?? ''));

    // Wan 3.0 supports first_frame + last_frame (without forcing ratio='adaptive'), seed, generate_audio=false
    const wanFrames = validateGenerateRequest(videoPayload({
      modelId: 'alibaba/wan-3.0',
      ratio: '9:16',
      res: '1080p',
      length: 10,
      audio: false,
      seed: 12345,
      references: [
        { ...imgRef(1), intent: 'first_frame' },
        { ...imgRef(2), intent: 'last_frame' }
      ]
    }), catalog);
    assert.equal(wanFrames.providerParams.ratio, '9:16');
    assert.equal(wanFrames.providerParams.resolution, '1080p');
    assert.equal(wanFrames.providerParams.generate_audio, false);
    assert.equal(wanFrames.providerParams.seed, 12345);
    assert.equal('return_last_frame' in wanFrames.providerParams, false);

    // Wan 3.0 rejects mixing frame_images with input_references and caps image_reference at 10
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'alibaba/wan-3.0',
      ratio: '16:9',
      res: '1080p',
      references: [{ ...imgRef(1), intent: 'first_frame' }, imgRef(2)]
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Incompatible reference combination' && /cannot be combined/.test((err as { details?: string }).details ?? ''));
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'alibaba/wan-3.0',
      ratio: '16:9',
      res: '1080p',
      references: Array.from({ length: 11 }, (_, idx) => imgRef(idx))
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Too many reference images' && /at most 10 reference image/.test((err as { details?: string }).details ?? ''));
    // Rejects server-managed OpenRouter fields in params
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'alibaba/wan-3.0',
      ratio: '16:9',
      res: '1080p',
      params: { frame_images: [] }
    }), catalog), (err: unknown) => err instanceof Error && err.message === 'Unsupported parameter' && /managed by the server/.test((err as { details?: string }).details ?? ''));
  });

  it('validates all frontier OpenRouter video models, extend defaults, taskRules, mixed ref limits, and model-specific couplings', () => {
    // Smoke-validate default text-to-video request for every OpenRouter video model in the catalog
    for (const entry of catalog.models.filter((item) => item.provider === 'openrouter')) {
      const durParam = entry.parameters.find((p) => p.name === 'duration');
      const resParam = entry.parameters.find((p) => p.name === 'resolution');
      const ratioParam = entry.parameters.find((p) => p.name === 'ratio');
      const validated = validateGenerateRequest(videoPayload({
        modelId: entry.id,
        ratio: String(ratioParam?.default ?? entry.capabilities.aspectRatios?.[0] ?? '16:9'),
        res: String(resParam?.default ?? entry.capabilities.resolutions?.[0] ?? '720p'),
        length: Number(durParam?.default ?? entry.capabilities.durationSeconds?.values?.[0] ?? entry.capabilities.durationSeconds?.minimum ?? 5),
        audio: Boolean(entry.capabilities.audio)
      }), catalog);
      assert.equal(validated.model.id, entry.id);
    }

    // Seedance 2.6: auto duration (-1), omni_reference_task_type edit omits ratio & enforces -1 + source_video; Flash allows solo audio
    const seedanceEdit = validateGenerateRequest(videoPayload({
      modelId: 'bytedance/seedance-2.6',
      ratio: '21:9',
      res: '4K',
      length: -1,
      params: { omni_reference_task_type: 'edit', watermark: false },
      references: [vidRef(1)]
    }), catalog);
    assert.equal(seedanceEdit.providerParams.duration, -1);
    assert.equal('ratio' in seedanceEdit.providerParams, false);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'bytedance/seedance-2.6',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      params: { omni_reference_task_type: 'edit' },
      references: [vidRef(1)]
    }), catalog), /Auto duration required for edit/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'bytedance/seedance-2.6',
      ratio: '16:9',
      res: '1080p',
      length: -1,
      params: { omni_reference_task_type: 'edit' },
      references: [imgRef(1)]
    }), catalog), /Source video required/);
    assert.doesNotThrow(() => validateGenerateRequest(videoPayload({
      modelId: 'bytedance/seedance-2.6-flash',
      ratio: '16:9',
      res: '720p',
      length: 5,
      references: [uploadedAudioRef(1)]
    }), catalog));

    // HappyWan Prime: 4K HDR vs 1080p HDR, edit omits ratio/duration, extend omits ratio & rejects source audio or non-video refs
    const hwExtend = validateGenerateRequest(videoPayload({
      modelId: 'alibaba/happywan-prime',
      ratio: '16:9',
      res: '4K',
      length: 45,
      params: { dynamic_range: 'hdr', task: 'extend' },
      references: [vidRef(1, 12)]
    }), catalog);
    assert.equal(hwExtend.providerParams.dynamic_range, 'hdr');
    assert.equal('ratio' in hwExtend.providerParams, false);
    assert.deepEqual(hwExtend.extension, { sourceMode: 'tail_5s', includeSourceAudio: false });
    const hwEdit = validateGenerateRequest(videoPayload({
      modelId: 'alibaba/happywan-prime',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      params: { task: 'edit' },
      references: [vidRef(1)]
    }), catalog);
    assert.equal('ratio' in hwEdit.providerParams, false);
    assert.equal('duration' in hwEdit.providerParams, false);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'alibaba/happywan-prime',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      params: { dynamic_range: 'hdr' }
    }), catalog), /HDR requires 4K resolution/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'alibaba/happywan-prime',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      params: { task: 'extend' },
      extension: { sourceMode: 'tail_5s', includeSourceAudio: true },
      references: [vidRef(1)]
    }), catalog), /Unsupported extension options/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'alibaba/happywan-prime',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      params: { task: 'extend' },
      references: [vidRef(1), imgRef(1)]
    }), catalog), /Only source video allowed/);

    // FLUX 3.1 Video: quality, always-on audio, maxTotalReferences=8, no last_frame; FLUX 3 Video: draft requires 720p & no image_reference
    const flux31Ok = validateGenerateRequest(videoPayload({
      modelId: 'black-forest-labs/flux-3-1-video',
      ratio: '2:1',
      res: '2K',
      length: 12,
      params: { quality: 'low' },
      references: [imgRef(1), imgRef(2), imgRef(3), vidRef(1), vidRef(2), uploadedAudioRef(1), uploadedAudioRef(2), uploadedAudioRef(3)]
    }), catalog);
    assert.equal(flux31Ok.providerParams.quality, 'low');
    assert.equal('generate_audio' in flux31Ok.providerParams, false);
    assert.throws(
      () => validateGenerateRequest(videoPayload({
        modelId: 'black-forest-labs/flux-3-1-video',
        ratio: '16:9',
        res: '1080p',
        length: 5,
        references: [imgRef(1), imgRef(2), imgRef(3), imgRef(4), vidRef(1), vidRef(2), uploadedAudioRef(1), uploadedAudioRef(2), uploadedAudioRef(3)]
      }), catalog),
      (err: unknown) => err instanceof Error && /Too many references/.test(err.message) && /at most 8 reference\(s\) in total/.test((err as { details?: string }).details ?? '')
    );
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'black-forest-labs/flux-3-1-video',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      references: [{ ...imgRef(1), intent: 'first_frame' }, { ...imgRef(2), intent: 'last_frame' }]
    }), catalog), /Unsupported reference intent/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'black-forest-labs/flux-3-video',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      params: { draft: true }
    }), catalog), /Draft mode requires 720p resolution/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'black-forest-labs/flux-3-video',
      ratio: '16:9',
      res: '720p',
      length: 5,
      references: [imgRef(1)]
    }), catalog), /Unsupported reference intent/);

    // xAI Grok Imagine Video: edit strips fields & <=8.7s; extend defaults full_video, enforces 2..10s via length OR params.duration, and <=15s source
    const grokEdit = validateGenerateRequest(videoPayload({
      modelId: 'x-ai/grok-imagine-video',
      ratio: '5:2',
      res: '720p',
      length: 12,
      audio: true,
      params: { task: 'edit' },
      references: [vidRef(1, 7.5)]
    }), catalog);
    assert.equal('resolution' in grokEdit.providerParams, false);
    assert.equal('ratio' in grokEdit.providerParams, false);
    assert.equal('duration' in grokEdit.providerParams, false);
    assert.equal('generate_audio' in grokEdit.providerParams, false);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'x-ai/grok-imagine-video',
      ratio: '16:9',
      res: '720p',
      length: 5,
      params: { task: 'edit' },
      references: [vidRef(1, 10)]
    }), catalog), /Source video too long/);
    const grokExtend = validateGenerateRequest(videoPayload({
      modelId: 'x-ai/grok-imagine-video',
      ratio: '16:9',
      res: '720p',
      length: 6,
      params: { task: 'extend' },
      references: [vidRef(1, 12)]
    }), catalog);
    assert.deepEqual(grokExtend.extension, { sourceMode: 'full_video', includeSourceAudio: false });
    assert.equal(grokExtend.providerParams.duration, 6);
    assert.throws(() => validateGenerateRequest({
      mode: 'video',
      modelId: 'x-ai/grok-imagine-video',
      prompt: 'Extend via params.duration bypass attempt',
      ratio: '16:9',
      res: '720p',
      params: { task: 'extend', duration: 15 },
      references: [vidRef(1, 6)]
    }, catalog), /Invalid parameter value/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'x-ai/grok-imagine-video',
      ratio: '16:9',
      res: '720p',
      length: 6,
      params: { task: 'extend' },
      references: [vidRef(1, 20)]
    }), catalog), /Source video too long/);

    // Gemini Omni 1.2 Flash: extend defaults full_video, 3..10s continuation cap, combined <=30s cap, no audio_reference
    const omniExtend = validateGenerateRequest(videoPayload({
      modelId: 'google/gemini-omni-1.2-flash',
      ratio: '16:9',
      res: '720p',
      length: 8,
      params: { task: 'extend' },
      references: [vidRef(1, 18)]
    }), catalog);
    assert.deepEqual(omniExtend.extension, { sourceMode: 'full_video', includeSourceAudio: false });
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'google/gemini-omni-1.2-flash',
      ratio: '16:9',
      res: '720p',
      length: 12,
      params: { task: 'extend' },
      references: [vidRef(1, 10)]
    }), catalog), /Invalid parameter value/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'google/gemini-omni-1.2-flash',
      ratio: '16:9',
      res: '720p',
      length: 10,
      params: { task: 'extend' },
      references: [vidRef(1, 24)]
    }), catalog), /Combined video too long/);

    // Veo 3.1 (OpenRouter) & Mischief 2: discrete durations, Veo image_reference requires 8s, Veo 3.1 Lite frame-only, disallow enum
    assert.equal(validateGenerateRequest(videoPayload({ modelId: 'google/veo-3.1', ratio: '16:9', res: '4K', length: 6, params: { person_generation: 'disallow' } }), catalog).providerParams.person_generation, 'disallow');
    assert.throws(() => validateGenerateRequest(videoPayload({ modelId: 'google/veo-3.1', ratio: '16:9', res: '720p', length: 5 }), catalog), /Invalid parameter value/);
    assert.throws(() => validateGenerateRequest(videoPayload({ modelId: 'google/veo-3.1', ratio: '16:9', res: '720p', length: 6, references: [imgRef(1)] }), catalog), /Reference images require 8s duration/);
    assert.doesNotThrow(() => validateGenerateRequest(videoPayload({ modelId: 'google/veo-3.1', ratio: '16:9', res: '720p', length: 8, references: [imgRef(1)] }), catalog));
    assert.throws(() => validateGenerateRequest(videoPayload({ modelId: 'google/veo-3.1-lite', ratio: '16:9', res: '720p', length: 8, references: [imgRef(1)] }), catalog), /Unsupported reference intent/);
    assert.throws(() => validateGenerateRequest(videoPayload({ modelId: 'tbc/mischief-2', ratio: '16:9', res: '768p', length: 8 }), catalog), /Invalid parameter value/);

    // HeyGen Video: audioReferenceRequiresVisual, 9/3/3 per-type caps, 1080p/2K ratio rule, duration > 15s enhancement cap
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'heygen/heygen-video-1',
      ratio: '16:9',
      res: '768p',
      length: 10,
      references: [uploadedAudioRef(1)]
    }), catalog), /Visual reference required/);
    assert.doesNotThrow(() => validateGenerateRequest(videoPayload({
      modelId: 'heygen/heygen-video-1',
      ratio: '16:9',
      res: '768p',
      length: 10,
      references: [imgRef(1), uploadedAudioRef(1)]
    }), catalog));
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'heygen/heygen-video-1',
      ratio: '16:9',
      res: '768p',
      length: 10,
      references: Array.from({ length: 10 }, (_, idx) => imgRef(idx))
    }), catalog), /Too many reference images/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'heygen/heygen-video-1',
      ratio: '1:1',
      res: '2K',
      length: 10
    }), catalog), /Unsupported aspect ratio for resolution/);
    assert.throws(() => validateGenerateRequest(videoPayload({
      modelId: 'heygen/heygen-video-1',
      ratio: '16:9',
      res: '768p',
      length: 20,
      params: { prompt_enhancement: 'ultraquality' }
    }), catalog), /Duration exceeds enhancement limit/);
  });

  it('runs a mocked image job through complete object metadata', async () => {
    const accepted = await fetch(`${baseUrl}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
    assert.equal(accepted.status, 202);
    const body = await accepted.json() as { jobId: string; status: string };
    assert.equal(body.status, 'queued');
    type StatusBody = { status: string; result?: { media: { key: string; contentType: string; kind?: string; role?: string } } };
    let status: StatusBody | null = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await (await fetch(`${baseUrl}/api/generate/${body.jobId}/status`)).json() as StatusBody;
      if (status?.status === 'complete') break;
    }
    assert.equal(status?.status, 'complete');
    assert.equal(status?.result?.media.contentType, 'image/png');
    assert.equal(status?.result?.media.kind, 'image');
    assert.equal(status?.result?.media.role, 'primary');
    assert.match(status?.result?.media.key ?? '', /^generations\//);
    assert(calls.some((call) => call.startsWith('generate:endpoint-')));
    assert(calls.some((call) => call.startsWith('put:generations/')));
    assert.match(lastProviderSize, /^\d+x\d+$/);
  });

  it('streams generation status over server-sent events', async () => {
    const accepted = await fetch(`${baseUrl}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
    assert.equal(accepted.status, 202);
    const body = await accepted.json() as { jobId: string; status: string };
    assert.equal(body.status, 'queued');

    const stream = await fetch(`${baseUrl}/api/generate/${body.jobId}/events`, { headers: { accept: 'text/event-stream' } });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get('content-type')?.startsWith('text/event-stream'), true);
    assert(stream.body);

    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (let i = 0; i < 10; i += 1) {
      const { done, value } = await reader.read();
      if (value) text += decoder.decode(value, { stream: !done });
      if (done || text.includes('"status":"complete"')) break;
    }
    await reader.cancel().catch(() => {});

    assert.match(text, /retry: 5000/);
    assert.match(text, /event: status/);
    assert(text.includes(`"jobId":"${body.jobId}"`));
    assert.match(text, /"status":"complete"/);
  });

  it('fails jobs safely when the provider or storage adapter fails and allows retrying storage failures without regenerating', async () => {
    providerFails = true;
    const accepted = await fetch(`${baseUrl}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
    const body = await accepted.json() as { jobId: string };
    type FailureStatus = { status: string; error?: string; progress?: { label?: string }; retryable?: boolean; failedStage?: string; result?: { media?: { key: string } } };
    let status: FailureStatus | null = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await (await fetch(`${baseUrl}/api/generate/${body.jobId}/status`)).json() as FailureStatus;
      if (status.status === 'failed') break;
    }
    assert.equal(status?.status, 'failed');
    assert.equal(status?.error, 'Failed to generate image');
    assert.equal(status?.progress?.label, 'Failed to generate image');
    assert.equal(status?.retryable, false);
    const rejectedRetry = await fetch(`${baseUrl}/api/generate/${body.jobId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(rejectedRetry.status, 400);

    providerFails = false;
    storageFails = true;
    const generateCallsBefore = calls.filter((entry) => entry.startsWith('generate:')).length;
    const acceptedStorage = await fetch(`${baseUrl}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
    const storageBody = await acceptedStorage.json() as { jobId: string };
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await (await fetch(`${baseUrl}/api/generate/${storageBody.jobId}/status`)).json() as FailureStatus;
      if (status.status === 'failed') break;
    }
    assert.equal(status?.status, 'failed');
    assert.equal(status?.progress?.label, 'Failed to save image');
    assert.equal(status?.retryable, true);
    assert.equal(status?.failedStage, 'upload_image');
    assert.equal(calls.filter((entry) => entry.startsWith('generate:')).length, generateCallsBefore + 1);

    storageFails = false;
    const retryResponse = await fetch(`${baseUrl}/api/generate/${storageBody.jobId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(retryResponse.status, 202);
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await (await fetch(`${baseUrl}/api/generate/${storageBody.jobId}/status`)).json() as FailureStatus;
      if (status.status === 'complete') break;
    }
    assert.equal(status?.status, 'complete');
    assert.ok(status?.result?.media?.key);
    assert.equal(calls.filter((entry) => entry.startsWith('generate:')).length, generateCallsBefore + 1);
  });

  it('logs provider failure details without exposing them in job status', async () => {
    const errors: string[] = [];
    const failingImageAdapter: ImageGenerationAdapter = {
      async generate() {
        throw new Error('mock provider failed with private upstream detail');
      }
    };
    const logger = {
      info() {},
      warn() {},
      error(...data: unknown[]) {
        errors.push(data.map(String).join(' '));
      }
    };
    const app = createTestApp({ catalog, config: testConfig(), imageAdapter: failingImageAdapter, storageAdapter, logger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
    const accepted = await response.json() as { jobId: string };
    type FailureStatus = { status: string; error?: string; progress?: { label?: string } };
    let status: FailureStatus | null = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await (await fetch(`http://127.0.0.1:${address.port}/api/generate/${accepted.jobId}/status`)).json() as FailureStatus;
      if (status.status === 'failed') break;
    }
    assert.equal(status?.status, 'failed');
    assert.equal(status?.error, 'Failed to generate image');
    assert.equal(status?.progress?.label, 'Failed to generate image');
    assert.doesNotMatch(JSON.stringify(status), /private upstream detail/);
    assert(errors.some((entry) => entry.includes('mock provider failed with private upstream detail')));
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('reports video task polling as generating after the provider task is created', async () => {
    let releaseProvider: (() => void) | null = null;
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        input.onTaskCreated?.('task-progress');
        await new Promise<void>((resolve) => { releaseProvider = resolve; });
        return {
          video: { bytes: Buffer.from('fake mp4'), contentType: 'video/mp4', durationSeconds: 5 },
          thumbnail: { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' },
          providerTask: { provider: 'byteplus', taskId: 'task-progress', modelId: input.model.id }
        };
      }
    };
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter, videoAdapter: routeVideoAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${root}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
    assert.equal(response.status, 202);
    const accepted = await response.json() as { jobId: string };
    type StatusBody = { status: string; progress?: { label?: string } };
    let status: StatusBody | null = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as StatusBody;
      if (status.progress?.label === 'Generating video') break;
    }
    assert.equal(status?.status, 'running');
    assert.equal(status?.progress?.label, 'Generating video');
    assert(releaseProvider);
    const finishProvider = releaseProvider as () => void;
    finishProvider();
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as StatusBody;
      if (status.status === 'complete') break;
    }
    assert.equal(status?.status, 'complete');
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('returns sanitized vendor details and usage for failed video and image jobs', async () => {
    const routeImageAdapter: ImageGenerationAdapter = {
      async generate() {
        throw new ImageProviderError('Prompt violates image safety guidelines. Request ID: req_img_1', {
          usage: { inputTokens: 15, outputTokens: 0, totalTokens: 15 }
        });
      }
    };
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate() {
        throw new VideoProviderError('Prompt violates the content policy. Request ID: req_123 task_id=task_456');
      }
    };
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter: routeImageAdapter, videoAdapter: routeVideoAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    type FailureStatus = { status: string; error?: string; retryable?: boolean; progress?: { label?: string }; usage?: { inputTokens: number; outputTokens: number; totalTokens: number } };
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
      assert.equal(response.status, 202);
      const accepted = await response.json() as { jobId: string };
      let status: FailureStatus | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        status = await (await fetch(`http://127.0.0.1:${address.port}/api/generate/${accepted.jobId}/status`)).json() as FailureStatus;
        if (status.status === 'failed') break;
      }
      assert.equal(status?.status, 'failed');
      assert.equal(status?.progress?.label, 'Failed to generate video');
      assert.equal(status?.error, 'Prompt violates the content policy');
      assert.equal(status?.retryable, false);
      assert.doesNotMatch(JSON.stringify(status), /req_123|task_456|Request ID|task_id/);
      const retryRejected = await fetch(`http://127.0.0.1:${address.port}/api/generate/${accepted.jobId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(retryRejected.status, 400);

      const imageResponse = await fetch(`http://127.0.0.1:${address.port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
      assert.equal(imageResponse.status, 202);
      const imageAccepted = await imageResponse.json() as { jobId: string };
      let imageStatus: FailureStatus | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        imageStatus = await (await fetch(`http://127.0.0.1:${address.port}/api/generate/${imageAccepted.jobId}/status`)).json() as FailureStatus;
        if (imageStatus.status === 'failed') break;
      }
      assert.equal(imageStatus?.status, 'failed');
      assert.equal(imageStatus?.progress?.label, 'Failed to generate image');
      assert.equal(imageStatus?.error, 'Prompt violates image safety guidelines');
      assert.deepEqual(imageStatus?.usage, { inputTokens: 15, outputTokens: 0, totalTokens: 15 });
      assert.doesNotMatch(JSON.stringify(imageStatus), /req_img_1|Request ID/);
    } finally {
      await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('runs a mocked video job through MP4 and thumbnail object metadata', async () => {
    const routeCalls: string[] = [];
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        routeCalls.push(`video:${input.endpointId}:${input.references.length}`);
        return {
          video: { bytes: Buffer.from('fake mp4'), contentType: 'video/mp4', durationSeconds: 5 },
          thumbnail: { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' },
          providerTask: { provider: 'byteplus', taskId: 'task-route', modelId: input.model.id, completedAt: new Date().toISOString() }
        };
      }
    };
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        routeCalls.push(`put:${input.contentType}:${input.key}`);
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
      },
      async presignGet(input: PresignGetInput) {
        routeCalls.push(`presign:${input.assetRole ?? 'primary'}:${input.key}`);
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        return { body: Buffer.from('fake image'), contentType: input.contentType ?? 'image/jpeg', size: 10 };
      }
    };
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter, videoAdapter: routeVideoAdapter, storageAdapter: routeStorage, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
    assert.equal(response.status, 202);
    const accepted = await response.json() as { jobId: string };
    type VideoStatus = { status: string; result?: { media: { contentType: string; kind?: string; thumbnail?: { contentType: string; kind?: string }; providerTask?: { taskId: string } } } };
    let status: VideoStatus | null = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await (await fetch(`http://127.0.0.1:${address.port}/api/generate/${accepted.jobId}/status`)).json() as VideoStatus;
      if (status.status === 'complete') break;
    }
    assert.equal(status?.status, 'complete');
    assert.equal(status?.result?.media.contentType, 'video/mp4');
    assert.equal(status?.result?.media.kind, 'video');
    assert.equal(status?.result?.media.thumbnail?.contentType, 'image/jpeg');
    assert.equal(status?.result?.media.providerTask?.taskId, 'task-route');
    assert(routeCalls.some((call) => call.startsWith('video:endpoint-')));
    assert(routeCalls.some((call) => call.startsWith('put:video/mp4:')));
    assert(routeCalls.some((call) => call.startsWith('put:image/jpeg:')));
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('presigns source video, first-frame, and image-reference thumbnail assets for video jobs', async () => {
    const routeCalls: string[] = [];
    const videoKey = createGenerationObjectKey('generations', 'job_123', 'video_ref', 'video/mp4');
    const thumbnailKey = createGenerationObjectKey('generations', 'job_123', 'last_frame_ref', 'image/jpeg');
    const videoMedia = { provider: 'byteplus-tos', key: videoKey, contentType: 'video/mp4', size: 20, createdAt: new Date().toISOString(), kind: 'video', role: 'primary' };
    const thumbnail = { provider: 'byteplus-tos', key: thumbnailKey, contentType: 'image/jpeg', size: 10, createdAt: new Date().toISOString(), kind: 'image', role: 'thumbnail' };
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        routeCalls.push(`video-refs:${input.references.map((reference) => `${reference.intent}:${reference.url}`).join('|')}`);
        return {
          video: { bytes: Buffer.from('fake mp4'), contentType: 'video/mp4', durationSeconds: 5 },
          thumbnail: { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' },
          providerTask: { provider: 'byteplus', taskId: 'task-reference', modelId: input.model.id, completedAt: new Date().toISOString() }
        };
      }
    };
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        routeCalls.push(`put:${input.contentType}:${input.key}`);
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
      },
      async presignGet(input: PresignGetInput) {
        routeCalls.push(`presign:${input.assetRole ?? 'primary'}:${input.contentType}:${input.key}`);
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        return { body: Buffer.from('fake image'), contentType: input.contentType ?? 'image/jpeg', size: 10 };
      }
    };
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter, videoAdapter: routeVideoAdapter, storageAdapter: routeStorage, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const omniResponse = await fetch(`http://127.0.0.1:${address.port}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(videoPayload({
        references: [
          { id: 'video-source', intent: 'source_video', media: videoMedia, thumbnail },
          { id: 'video-image-ref', intent: 'image_reference', media: videoMedia, thumbnail }
        ],
        referenceSelections: [
          { generationId: 'video-source', intent: 'source_video' },
          { generationId: 'video-image-ref', intent: 'image_reference' }
        ]
      }))
    });
    assert.equal(omniResponse.status, 202);
    const omniAccepted = await omniResponse.json() as { jobId: string };
    for (let i = 0; i < 20 && !routeCalls.some((call) => call.startsWith('video-refs:')); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert(routeCalls.includes(`presign:primary:video/mp4:${videoKey}`));
    assert(routeCalls.includes(`presign:thumbnail:image/jpeg:${thumbnailKey}`));
    const omniReferences = routeCalls.find((call) => call.startsWith('video-refs:')) ?? '';
    assert(omniReferences.includes(`source_video:https://signed.example.test/${videoKey}`));
    assert(omniReferences.includes(`image_reference:https://signed.example.test/${thumbnailKey}`));
    const omniStatus = await (await fetch(`http://127.0.0.1:${address.port}/api/generate/${omniAccepted.jobId}/status`)).json() as { status: string };
    assert.equal(omniStatus.status, 'complete');

    const firstFrameResponse = await fetch(`http://127.0.0.1:${address.port}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(videoPayload({
        references: [{ id: 'video-first-frame', intent: 'first_frame', media: videoMedia, thumbnail }],
        referenceSelections: [{ generationId: 'video-first-frame', intent: 'first_frame' }]
      }))
    });
    assert.equal(firstFrameResponse.status, 202);
    const firstFrameAccepted = await firstFrameResponse.json() as { jobId: string };
    for (let i = 0; i < 20 && routeCalls.filter((call) => call.startsWith('video-refs:')).length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    const firstFrameReferences = routeCalls.filter((call) => call.startsWith('video-refs:'))[1] ?? '';
    assert.equal(firstFrameReferences, `video-refs:first_frame:https://signed.example.test/${thumbnailKey}`);
    const firstFrameStatus = await (await fetch(`http://127.0.0.1:${address.port}/api/generate/${firstFrameAccepted.jobId}/status`)).json() as { status: string };
    assert.equal(firstFrameStatus.status, 'complete');
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('preserves uploaded MP4 and allows retrying thumbnail upload with a full fresh retry budget', async () => {
    const routeCalls: string[] = [];
    let thumbAttempts = 0;
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        routeCalls.push(`video:${input.endpointId}`);
        return {
          video: { bytes: Buffer.from('fake mp4'), contentType: 'video/mp4' },
          thumbnail: { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' },
          providerTask: { provider: 'byteplus', taskId: 'task-fail', modelId: input.model.id }
        };
      }
    };
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        routeCalls.push(`put:${input.contentType}:${input.key}`);
        if (input.contentType === 'image/jpeg') {
          thumbAttempts += 1;
          // Exhaust all 3 initial attempts AND fail the first 2 attempts of the manual retry,
          // succeeding on attempt 3 of the manual retry (attempt #6 overall) to verify full retry reset.
          if (thumbAttempts <= 5) throw new HttpStatusError('mock thumbnail upload failed', 503);
        }
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        return { body: Buffer.from('fake image'), contentType: input.contentType ?? 'image/jpeg', size: 10 };
      },
      async deleteObject(key: string) {
        routeCalls.push(`delete:${key}`);
      }
    };
    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true }),
      imageAdapter,
      videoAdapter: routeVideoAdapter,
      storageAdapter: routeStorage,
      logger: testLogger,
      production: false,
      retryPolicy: fastRetryPolicy,
      mediaRetryPolicy: fastRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${root}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
    assert.equal(response.status, 202);
    const accepted = await response.json() as { jobId: string };
    type JobStatus = { status: string; retryable?: boolean; failedStage?: string; result?: { media?: { key: string; thumbnail?: { key: string } } } };
    let status: JobStatus | null = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as JobStatus;
      if (status.status === 'failed') break;
    }
    assert.equal(status?.status, 'failed');
    assert.equal(status?.retryable, true);
    assert.equal(status?.failedStage, 'upload_thumbnail');
    assert.equal(status?.result, undefined);
    assert.equal(thumbAttempts, 3);
    assert.equal(routeCalls.some((call) => call.startsWith('delete:')), false, 'uploaded MP4 must be preserved for retry');

    const retryResponse = await fetch(`${root}/api/generate/${accepted.jobId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(retryResponse.status, 202);
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as JobStatus;
      if (status.status === 'complete') break;
    }
    assert.equal(status?.status, 'complete');
    assert.ok(status?.result?.media?.key);
    assert.ok(status?.result?.media?.thumbnail?.key);
    assert.equal(thumbAttempts, 6);
    assert.equal(routeCalls.filter((call) => call.startsWith('video:')).length, 1, 'video generation must not re-run');
    assert.equal(routeCalls.filter((call) => call.startsWith('put:video/mp4:')).length, 1, 'MP4 upload must not re-run');
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('retries transient video upload errors automatically without failing the job', async () => {
    let mp4Attempts = 0;
    let videoGenerates = 0;
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        videoGenerates += 1;
        return {
          video: { bytes: Buffer.from('fake mp4'), contentType: 'video/mp4', durationSeconds: 5 },
          thumbnail: { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' },
          providerTask: { provider: 'byteplus', taskId: 'task-auto-retry', modelId: input.model.id }
        };
      }
    };
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        if (input.contentType === 'video/mp4') {
          mp4Attempts += 1;
          if (mp4Attempts < 3) throw new Error('BytePlus TOS upload timed out.');
        }
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        return { body: Buffer.from('fake image'), contentType: input.contentType ?? 'image/jpeg', size: 10 };
      }
    };
    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true }),
      imageAdapter,
      videoAdapter: routeVideoAdapter,
      storageAdapter: routeStorage,
      logger: testLogger,
      production: false,
      retryPolicy: fastRetryPolicy,
      mediaRetryPolicy: fastRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${root}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
    const accepted = await response.json() as { jobId: string };
    let status: { status: string } | null = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as { status: string };
      if (status.status === 'complete' || status.status === 'failed') break;
    }
    assert.equal(status?.status, 'complete');
    assert.equal(videoGenerates, 1);
    assert.equal(mp4Attempts, 3);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('refreshes expired provider thumbnail URLs on manual retry and supports restart recovery', async () => {
    let taskCreates = 0;
    let refreshes = 0;
    let thumbDownloads = 0;
    let mp4Uploads = 0;
    const stagedVideoAdapter: VideoGenerationAdapter = {
      async generate() { throw new Error('staged path should be used'); },
      async generateTask(input) {
        taskCreates += 1;
        return {
          providerTask: { provider: 'byteplus', taskId: 'task-staged-1', modelId: input.model.id, completedAt: new Date().toISOString() },
          videoSource: { kind: 'url', url: 'https://provider.example/v1.mp4' },
          thumbnailSource: { kind: 'url', url: 'https://provider.example/expired-thumb.jpg' },
          durationSeconds: 5
        };
      },
      async refreshCompletedTask(taskId, modelId) {
        refreshes += 1;
        return {
          providerTask: { provider: 'byteplus', taskId, modelId, completedAt: new Date().toISOString() },
          videoSource: { kind: 'url', url: 'https://provider.example/v2.mp4' },
          thumbnailSource: { kind: 'url', url: 'https://provider.example/fresh-thumb.jpg' },
          durationSeconds: 5
        };
      },
      async downloadVideo() {
        return { bytes: Buffer.from('mp4-bytes'), contentType: 'video/mp4', durationSeconds: 5 };
      },
      async prepareThumbnail(task) {
        thumbDownloads += 1;
        if (task.thumbnailSource.kind === 'url' && task.thumbnailSource.url.includes('expired')) {
          if (thumbDownloads <= 3) throw new HttpStatusError('BytePlus thumbnail download failed (503).', 503);
          throw new HttpStatusError('BytePlus thumbnail download failed (403).', 403);
        }
        return { bytes: Buffer.from('jpg-bytes'), contentType: 'image/jpeg' };
      }
    };
    const stagedStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        if (input.contentType === 'video/mp4') mp4Uploads += 1;
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        return { body: Buffer.from('img'), contentType: input.contentType ?? 'image/jpeg', size: 3 };
      }
    };

    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true }),
      imageAdapter,
      videoAdapter: stagedVideoAdapter,
      storageAdapter: stagedStorage,
      logger: testLogger,
      production: false,
      retryPolicy: fastRetryPolicy,
      mediaRetryPolicy: fastRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;

    const accepted = await (await fetch(`${root}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) })).json() as { jobId: string };
    type RecoveryStatus = { status: string; retryable?: boolean; failedStage?: string; recovery?: { modelId: string; generationId?: string; providerTask?: { provider: string; taskId: string; modelId: string }; uploadedVideo?: { key: string; contentType: string; size: number; createdAt: string; provider: string } } };
    let status: RecoveryStatus | null = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as RecoveryStatus;
      if (status.status === 'failed') break;
    }
    assert.equal(status?.status, 'failed');
    assert.equal(status?.retryable, true);
    assert.equal(status?.failedStage, 'download_thumbnail');
    assert.equal(mp4Uploads, 1);
    assert.ok(status?.recovery?.uploadedVideo?.key);

    // Manual retry gets 403 on expired thumbnail URL -> refreshes provider task -> downloads fresh thumbnail -> completes!
    const retryRes = await fetch(`${root}/api/generate/${accepted.jobId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(retryRes.status, 202);
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as RecoveryStatus;
      if (status.status === 'complete') break;
    }
    assert.equal(status?.status, 'complete');
    assert.equal(taskCreates, 1);
    assert.equal(mp4Uploads, 1);
    assert.equal(refreshes, 1);

    // Verify server-restart fallback recovery on a fresh app instance with empty JobStore
    const restartedApp = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true }),
      imageAdapter,
      videoAdapter: stagedVideoAdapter,
      storageAdapter: stagedStorage,
      logger: testLogger,
      production: false,
      retryPolicy: fastRetryPolicy,
      mediaRetryPolicy: fastRetryPolicy
    });
    const restartedServer = await new Promise<Server>((resolve) => { const s = restartedApp.listen(0, () => resolve(s)); });
    const restartedAddr = restartedServer.address();
    assert(restartedAddr && typeof restartedAddr === 'object');
    const restartedRoot = `http://127.0.0.1:${restartedAddr.port}`;
    const recoveredVideoKey = createGenerationObjectKey('generations', 'job_restarted', 'gen_rec', 'video/mp4');
    const restartRetry = await fetch(`${restartedRoot}/api/generate/job_restarted/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        recovery: {
          modelId: videoModel.id,
          generationId: 'gen_rec',
          providerTask: { provider: 'byteplus', taskId: 'task-staged-1', modelId: videoModel.id },
          uploadedVideo: { provider: 'byteplus-tos', key: recoveredVideoKey, contentType: 'video/mp4', size: 9, createdAt: new Date().toISOString() }
        }
      })
    });
    assert.equal(restartRetry.status, 202);
    type RestartedStatus = { status: string; result?: { media?: { key: string; thumbnail?: { key: string } } } };
    let restartedStatus: RestartedStatus | null = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      restartedStatus = await (await fetch(`${restartedRoot}/api/generate/job_restarted/status`)).json() as RestartedStatus;
      if (restartedStatus.status === 'complete' || restartedStatus.status === 'failed') break;
    }
    assert.equal(restartedStatus?.status, 'complete');
    assert.equal(restartedStatus?.result?.media?.key, recoveredVideoKey);
    assert.ok(restartedStatus?.result?.media?.thumbnail?.key);
    assert.equal(mp4Uploads, 1, 'restarted recovery must reuse already-uploaded MP4');

    await new Promise<void>((resolve, reject) => restartedServer.close((error) => error ? reject(error) : resolve()));
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('aborts active video jobs and calls provider cancel when a task id is known', async () => {
    const routeCalls: string[] = [];
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        routeCalls.push(`generate-signal:${Boolean(input.signal)}`);
        input.onTaskCreated?.('task-cancel');
        return new Promise<never>((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => reject(new Error('aborted by test')), { once: true });
        });
      },
      async cancel(taskId: string) {
        routeCalls.push(`cancel:${taskId}`);
      }
    };
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter, videoAdapter: routeVideoAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${root}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
    assert.equal(response.status, 202);
    const accepted = await response.json() as { jobId: string };
    for (let i = 0; i < 20 && !routeCalls.includes('generate-signal:true'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const cancelResponse = await fetch(`${root}/api/generate/${accepted.jobId}/cancel`, { method: 'POST' });
    assert.equal(cancelResponse.status, 200);
    const cancelled = await cancelResponse.json() as { status: string };
    assert.equal(cancelled.status, 'cancelled');
    for (let i = 0; i < 20 && !routeCalls.includes('cancel:task-cancel'); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert(routeCalls.includes('cancel:task-cancel'));
    const status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as { status: string };
    assert.equal(status.status, 'cancelled');
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('cleans up uploaded video objects when cancellation happens during upload', async () => {
    const routeCalls: string[] = [];
    let uploadedVideoKey = '';
    let releaseThumbnailUpload: (() => void) | null = null;
    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate(input) {
        input.onTaskCreated?.('task-upload-cancel');
        return {
          video: { bytes: Buffer.from('fake mp4'), contentType: 'video/mp4' },
          thumbnail: { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' },
          providerTask: { provider: 'byteplus', taskId: 'task-upload-cancel', modelId: input.model.id }
        };
      },
      async cancel(taskId: string) {
        routeCalls.push(`cancel:${taskId}`);
      }
    };
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        routeCalls.push(`put:${input.contentType}:${input.key}`);
        if (input.contentType === 'video/mp4') uploadedVideoKey = input.key;
        if (input.contentType === 'image/jpeg') await new Promise<void>((resolve) => { releaseThumbnailUpload = resolve; });
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString(), bucket: 'lucidio-test', region: 'test-region' };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        return { body: Buffer.from('fake image'), contentType: input.contentType ?? 'image/jpeg', size: 10 };
      },
      async deleteObject(key: string) {
        routeCalls.push(`delete:${key}`);
      }
    };
    const app = createTestApp({ catalog, config: testConfig({ includeVideo: true }), imageAdapter, videoAdapter: routeVideoAdapter, storageAdapter: routeStorage, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${root}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) });
    const accepted = await response.json() as { jobId: string };
    for (let i = 0; i < 20 && !releaseThumbnailUpload; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert(releaseThumbnailUpload);
    const finishThumbnailUpload = releaseThumbnailUpload as () => void;
    const cancelResponse = await fetch(`${root}/api/generate/${accepted.jobId}/cancel`, { method: 'POST' });
    assert.equal(cancelResponse.status, 200);
    finishThumbnailUpload();
    for (let i = 0; i < 20 && !routeCalls.some((call) => call.startsWith('delete:')); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert(routeCalls.includes(`delete:${uploadedVideoKey}`));
    const status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as { status: string; result?: unknown };
    assert.equal(status.status, 'cancelled');
    assert.equal(status.result, undefined);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('rejects missing endpoint config before job creation', async () => {
    const badConfig = testConfig();
    badConfig.providers.byteplus!.modelArk.modelEndpointIds[imageModel.id] = 'BYTEPLUS_ACCOUNT_ENDPOINT_ID_PLACEHOLDER';
    const app = createTestApp({ catalog, config: badConfig, imageAdapter, storageAdapter, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(validPayload()) });
    assert.equal(response.status, 500);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('rejects arbitrary object keys and content-type/key mismatches at presign boundary', async () => {
    const response = await fetch(`${baseUrl}/api/media/presign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: '../secret', purpose: 'preview' }) });
    assert.equal(response.status, 400);

    const videoKey = createGenerationObjectKey('generations', 'job_123', 'gen_456', 'video/mp4');
    const signedVideo = await fetch(`${baseUrl}/api/media/presign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: videoKey, purpose: 'download', contentType: 'video/mp4', assetRole: 'primary' }) });
    assert.equal(signedVideo.status, 200);

    const badRole = await fetch(`${baseUrl}/api/media/presign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: videoKey, purpose: 'preview', contentType: 'video/mp4', assetRole: 'thumbnail' }) });
    assert.equal(badRole.status, 400);

    const mismatch = await fetch(`${baseUrl}/api/media/presign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: videoKey, purpose: 'preview', contentType: 'image/png', assetRole: 'primary' }) });
    assert.equal(mismatch.status, 400);
  });

  it('returns resized WebP thumbnails for stored image media', async () => {
    const source = await sharp({ create: { width: 960, height: 540, channels: 3, background: '#6366f1' } }).jpeg().toBuffer();
    const imageKey = createGenerationObjectKey('generations', 'job_123', 'gen_thumb', 'image/jpeg');
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString() };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject(input: GetObjectInput) {
        assert.equal(input.key, imageKey);
        assert.equal(input.maxBytes, 40 * 1024 * 1024);
        return { body: source, contentType: 'image/jpeg', size: source.length };
      }
    };
    const app = createTestApp({ catalog, config: testConfig(), imageAdapter, storageAdapter: routeStorage, logger: testLogger, production: false });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/media/thumbnail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: imageKey, contentType: 'image/jpeg', assetRole: 'primary' }) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    const thumbnail = Buffer.from(await response.arrayBuffer());
    const metadata = await sharp(thumbnail).metadata();
    assert.equal(metadata.format, 'webp');
    assert((metadata.width ?? 0) <= 320);
    assert((metadata.height ?? 0) <= 320);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('retries transient storage read errors on POST /api/media/thumbnail', async () => {
    const source = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#6366f1' } }).jpeg().toBuffer();
    const imageKey = createGenerationObjectKey('generations', 'job_123', 'gen_thumb_retry', 'image/jpeg');
    let getAttempts = 0;
    const routeStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString() };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType, filename: input.filename };
      },
      async getObject() {
        getAttempts += 1;
        if (getAttempts < 3) throw new HttpStatusError('BytePlus TOS download failed (503): temporary', 503);
        return { body: source, contentType: 'image/jpeg', size: source.length };
      }
    };
    const app = createTestApp({
      catalog,
      config: testConfig(),
      imageAdapter,
      storageAdapter: routeStorage,
      logger: testLogger,
      production: false,
      mediaRetryPolicy: fastRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/media/thumbnail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: imageKey, contentType: 'image/jpeg', assetRole: 'primary' }) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.equal(getAttempts, 3);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('rejects thumbnail requests for non-image and invalid media keys', async () => {
    const badKey = await fetch(`${baseUrl}/api/media/thumbnail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: '../secret' }) });
    assert.equal(badKey.status, 400);

    const videoKey = createGenerationObjectKey('generations', 'job_123', 'gen_video', 'video/mp4');
    const videoResponse = await fetch(`${baseUrl}/api/media/thumbnail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: videoKey, contentType: 'video/mp4' }) });
    assert.equal(videoResponse.status, 400);
  });

  it('auto-resumes polling persisted in-flight video jobs on server restart and fails unresumable queued jobs cleanly', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-jobs-test-'));
    const persistPath = path.join(tempDir, 'jobs.json');
    try {
      const store1 = new JobStore({ persistPath, logger: testLogger });
      const orphanedQueued = store1.create({ modality: 'image', modelId: imageModel.id, keyPrefix: 'generations' });
      const midCancelRunning = store1.create({
        modality: 'video',
        modelId: videoModel.id,
        status: 'running',
        cancelled: true,
        providerTask: { provider: 'openrouter', taskId: 'gen-vid-mid-cancel', modelId: videoModel.id }
      });

      const firstVideoAdapter: VideoGenerationAdapter = {
        async generate() { throw new Error('staged path should be used'); },
        async generateTask(input) {
          input.onTaskCreated?.('task-survive-restart');
          return new Promise<never>(() => {});
        }
      };
      const app1 = createTestApp({
        catalog,
        config: testConfig({ includeVideo: true }),
        imageAdapter,
        videoAdapter: firstVideoAdapter,
        storageAdapter,
        jobStore: store1,
        logger: testLogger,
        production: false,
        retryPolicy: fastRetryPolicy,
        mediaRetryPolicy: fastRetryPolicy,
        autoResume: false
      });
      const server1 = await new Promise<Server>((resolve) => { const s = app1.listen(0, () => resolve(s)); });
      const addr1 = server1.address();
      assert(addr1 && typeof addr1 === 'object');
      const root1 = `http://127.0.0.1:${addr1.port}`;

      const accepted = await (await fetch(`${root1}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(videoPayload()) })).json() as { jobId: string };
      type RunningStatus = { status: string; recovery?: { providerTask?: { taskId: string } } };
      let runningStatus: RunningStatus | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        runningStatus = await (await fetch(`${root1}/api/generate/${accepted.jobId}/status`)).json() as RunningStatus;
        if (runningStatus.recovery?.providerTask?.taskId === 'task-survive-restart') break;
      }
      assert.equal(runningStatus?.status, 'running');
      assert.equal(runningStatus?.recovery?.providerTask?.taskId, 'task-survive-restart');
      await new Promise<void>((resolve, reject) => server1.close((error) => error ? reject(error) : resolve()));

      // Simulate server restart with a brand new JobStore loading from persistPath.
      const resumedTaskIds: string[] = [];
      const secondVideoAdapter: VideoGenerationAdapter = {
        async generate() { throw new Error('should not create a new task on restart'); },
        async resumeTask(taskId, modelId) {
          resumedTaskIds.push(taskId);
          return {
            providerTask: { provider: 'byteplus', taskId, modelId, completedAt: new Date().toISOString() },
            videoSource: { kind: 'url', url: 'https://provider.example/resumed.mp4' },
            thumbnailSource: { kind: 'url', url: 'https://provider.example/resumed.jpg' },
            durationSeconds: 5
          };
        },
        async downloadVideo() {
          return { bytes: Buffer.from('resumed-mp4'), contentType: 'video/mp4', durationSeconds: 5 };
        },
        async prepareThumbnail() {
          return { bytes: Buffer.from('resumed-jpg'), contentType: 'image/jpeg' };
        }
      };
      const store2 = new JobStore({ persistPath, logger: testLogger });
      const app2 = createTestApp({
        catalog,
        config: testConfig({ includeVideo: true }),
        imageAdapter,
        videoAdapter: secondVideoAdapter,
        storageAdapter,
        jobStore: store2,
        logger: testLogger,
        production: false,
        retryPolicy: fastRetryPolicy,
        mediaRetryPolicy: fastRetryPolicy
      });
      const server2 = await new Promise<Server>((resolve) => { const s = app2.listen(0, () => resolve(s)); });
      const addr2 = server2.address();
      assert(addr2 && typeof addr2 === 'object');
      const root2 = `http://127.0.0.1:${addr2.port}`;

      type CompleteStatus = { status: string; retryable?: boolean; providerTask?: { taskId: string }; result?: { media?: { key: string; providerTask?: { taskId: string } } } };
      let finalStatus: CompleteStatus | null = null;
      for (let i = 0; i < 30; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        finalStatus = await (await fetch(`${root2}/api/generate/${accepted.jobId}/status`)).json() as CompleteStatus;
        if (finalStatus.status === 'complete' || finalStatus.status === 'failed') break;
      }
      assert.deepEqual(resumedTaskIds, ['task-survive-restart']);
      assert.equal(finalStatus?.status, 'complete');
      assert.equal(finalStatus?.result?.media?.providerTask?.taskId, 'task-survive-restart');

      const queuedAfterRestart = await (await fetch(`${root2}/api/generate/${orphanedQueued.id}/status`)).json() as CompleteStatus;
      assert.equal(queuedAfterRestart.status, 'failed');
      assert.equal(queuedAfterRestart.retryable, false);

      const midCancelAfterRestart = await (await fetch(`${root2}/api/generate/${midCancelRunning.id}/status`)).json() as CompleteStatus;
      assert.equal(midCancelAfterRestart.status, 'cancelled');
      assert.equal(midCancelAfterRestart.providerTask?.taskId, 'gen-vid-mid-cancel');

      await new Promise<void>((resolve, reject) => server2.close((error) => error ? reject(error) : resolve()));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports idempotent client-triggered POST /api/generate/:jobId/resume when server job store is empty', async () => {
    let resumeCalls = 0;
    const resumeVideoAdapter: VideoGenerationAdapter = {
      async generate() { throw new Error('should not create a new task'); },
      async resumeTask(taskId, modelId) {
        resumeCalls += 1;
        return {
          providerTask: { provider: 'byteplus', taskId, modelId, completedAt: new Date().toISOString() },
          videoSource: { kind: 'url', url: 'https://provider.example/client-resume.mp4' },
          thumbnailSource: { kind: 'url', url: 'https://provider.example/client-resume.jpg' },
          durationSeconds: 5
        };
      },
      async downloadVideo() {
        return { bytes: Buffer.from('mp4'), contentType: 'video/mp4', durationSeconds: 5 };
      },
      async prepareThumbnail() {
        return { bytes: Buffer.from('jpg'), contentType: 'image/jpeg' };
      }
    };
    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true }),
      imageAdapter,
      videoAdapter: resumeVideoAdapter,
      storageAdapter,
      logger: testLogger,
      production: false,
      retryPolicy: fastRetryPolicy,
      mediaRetryPolicy: fastRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;

    const body = JSON.stringify({
      recovery: {
        modelId: videoModel.id,
        generationId: 'gen_client_resume',
        providerTask: { provider: 'byteplus', taskId: 'task-client-resume', modelId: videoModel.id }
      }
    });
    const firstResume = await fetch(`${root}/api/generate/job_client_resume/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(firstResume.status, 202);
    const secondResume = await fetch(`${root}/api/generate/job_client_resume/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(secondResume.status, 200);

    type ResumeStatus = { status: string; result?: { media?: { providerTask?: { taskId: string } } } };
    let status: ResumeStatus | null = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = await (await fetch(`${root}/api/generate/job_client_resume/status`)).json() as ResumeStatus;
      if (status.status === 'complete' || status.status === 'failed') break;
    }
    assert.equal(status?.status, 'complete');
    assert.equal(status?.result?.media?.providerTask?.taskId, 'task-client-resume');
    assert.equal(resumeCalls, 1);
    await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
  });

  it('uploads validated WAV/MP3 audio references for Muse Video 2 and distinguishes invalid media (400), unsupported MIME (400), and preprocessor errors (500)', async () => {
    const uploadedKeys: string[] = [];
    const stubPreprocessor: VideoPreprocessor = {
      async validateUploadedAudio(bytes, contentType) {
        if (bytes.toString('utf8') === 'bad-audio') throw new InvalidMediaError('Audio bytes do not match declared format.');
        if (bytes.toString('utf8') === 'boom-audio') throw new Error('ffmpeg binary ENOENT');
        return { durationSeconds: contentType === 'audio/wav' ? 7.5 : 4.2 };
      },
      async prepareExtensionSourceVideo() {
        throw new Error('not called');
      },
      async extractVideoAudioWav() {
        throw new Error('not called');
      }
    };
    const audioStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        uploadedKeys.push(input.key);
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString() };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType };
      },
      async getObject() {
        throw new Error('not called');
      }
    };
    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true, includeOpenRouter: true }),
      imageAdapter,
      storageAdapter: audioStorage,
      videoPreprocessor: stubPreprocessor,
      logger: testLogger,
      production: false
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;

    try {
      const wavRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('meta/muse-video-2')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/x-wav' },
        body: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')
      });
      assert.equal(wavRes.status, 201);
      const wavJson = await wavRes.json() as { media: { key: string; contentType: string; kind: string; durationSeconds: number } };
      assert.equal(isUploadedReferenceKey(wavJson.media.key, 'generations'), true);
      assert.equal(wavJson.media.contentType, 'audio/wav');
      assert.equal(wavJson.media.kind, 'audio');
      assert.equal(wavJson.media.durationSeconds, 7.5);
      assert.equal(uploadedKeys.includes(wavJson.media.key), true);

      const badAudioRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('meta/muse-video-2')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/mpeg' },
        body: Buffer.from('bad-audio')
      });
      assert.equal(badAudioRes.status, 400);

      const serverErrorRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('meta/muse-video-2')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/mpeg' },
        body: Buffer.from('boom-audio')
      });
      assert.equal(serverErrorRes.status, 500);

      const oggRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('meta/muse-video-2')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/ogg' },
        body: Buffer.from('OggS')
      });
      assert.equal(oggRes.status, 400);
      const oggJson = await oggRes.json() as { error?: string; details?: string };
      assert.equal(oggJson.error, 'Invalid reference audio');
      assert.match(oggJson.details ?? '', /WAV or MP3/);

      const wanAudioRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('alibaba/wan-3.0')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')
      });
      assert.equal(wanAudioRes.status, 201);

      const unsupportedModelRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('google/veo-3.1')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')
      });
      assert.equal(unsupportedModelRes.status, 400);

      const imageOnMuseRes = await fetch(`${root}/api/references/upload?modelId=${encodeURIComponent('meta/muse-video-2')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: Buffer.from('not-a-real-png')
      });
      assert.equal(imageOnMuseRes.status, 400);
      const imageOnMuseJson = await imageOnMuseRes.json() as { error?: string; details?: string };
      assert.equal(imageOnMuseJson.error, 'Unsupported model');
      assert.match(imageOnMuseJson.details ?? '', /Seedream 5/i);
    } finally {
      await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('preprocesses tail_5s + source audio (@Audio1) + explicit audio references for Muse Video 2 extend jobs and cleans up temp TOS objects', async () => {
    const sourceKey = createGenerationObjectKey('generations', 'job_src', 'src_vid', 'video/mp4');
    const otherVideoKey = createGenerationObjectKey('generations', 'job_src', 'voice_vid', 'video/mp4');
    const imageKey = createGenerationObjectKey('generations', 'job_src', 'char_img', 'image/png');
    const uploadedWavKey = createReferenceObjectKey('generations', 'audio/wav');

    const storedObjects = new Map<string, { body: Buffer; contentType: string }>([
      [sourceKey, { body: Buffer.from('source-full-mp4'), contentType: 'video/mp4' }],
      [otherVideoKey, { body: Buffer.from('voice-video-mp4'), contentType: 'video/mp4' }]
    ]);
    const uploadedKeys: string[] = [];
    const deletedKeys: string[] = [];
    const seenAdapterRefs: Array<Array<{ generationId: string; intent: string; url: string; contentType: string }>> = [];
    const seenPreprocessCalls: Array<{ sourceMode: string; targetRatio: string }> = [];
    let failNextAdapter = false;
    let sourceIsSilent = false;
    let headObjectSizeOverride: number | null = null;

    const extStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        uploadedKeys.push(input.key);
        storedObjects.set(input.key, { body: input.body, contentType: input.contentType });
        return { provider: 'byteplus-tos', key: input.key, contentType: input.contentType, size: input.body.length, createdAt: new Date().toISOString() };
      },
      async presignGet(input: PresignGetInput) {
        return { url: `https://signed.example.test/${input.key}`, expiresAt: new Date(Date.now() + 60_000).toISOString(), contentType: input.contentType };
      },
      async getObject(input: GetObjectInput) {
        const found = storedObjects.get(input.key);
        if (!found) throw new Error(`missing key ${input.key}`);
        return { body: found.body, contentType: found.contentType, size: found.body.length };
      },
      async headObject(_input) {
        return { size: headObjectSizeOverride ?? 200, contentType: 'audio/wav' };
      },
      async deleteObject(key: string) {
        deletedKeys.push(key);
        storedObjects.delete(key);
      }
    };

    const extPreprocessor: VideoPreprocessor = {
      async validateUploadedAudio() {
        return { durationSeconds: 5 };
      },
      async prepareExtensionSourceVideo(input) {
        seenPreprocessCalls.push({ sourceMode: input.sourceMode, targetRatio: input.targetRatio });
        if (input.sourceAudio === 'required' && sourceIsSilent) {
          throw new VideoProviderError('Source video has no audio track, so @Audio1 could not be attached. Turn off "Source audio (@Audio1)" to use your other audio references.');
        }
        return {
          normalized: true,
          bytes: Buffer.from('tail-5s-normalized-mp4'),
          contentType: 'video/mp4',
          ...(input.sourceAudio && input.sourceAudio !== 'none' && !sourceIsSilent
            ? { sourceAudio: { bytes: Buffer.from('RIFFsrcWAVE'), contentType: 'audio/wav' as const } }
            : {})
        };
      },
      async extractVideoAudioWav() {
        return {
          bytes: Buffer.from('RIFFotherWAVE'),
          contentType: 'audio/wav'
        };
      }
    };

    const extVideoAdapter: VideoGenerationAdapter = {
      async generate() { throw new Error('unused'); },
      async generateTask(input) {
        seenAdapterRefs.push(input.references.map((r) => ({ generationId: r.generationId, intent: r.intent, url: r.url, contentType: r.contentType })));
        if (failNextAdapter) throw new VideoProviderError('Simulated provider failure');
        return {
          providerTask: { provider: 'openrouter', taskId: 'gen-vid-ext-ok', modelId: input.model.id },
          videoSource: { kind: 'inline', bytes: Buffer.from('new-segment-mp4'), contentType: 'video/mp4' },
          thumbnailSource: { kind: 'extract_from_video' },
          durationSeconds: 10
        };
      },
      async prepareThumbnail() {
        return { bytes: Buffer.from('thumb-webp'), contentType: 'image/webp', width: 320, height: 180 };
      }
    };

    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true, includeOpenRouter: true }),
      imageAdapter,
      videoAdapter: extVideoAdapter,
      videoPreprocessor: extPreprocessor,
      storageAdapter: extStorage,
      logger: testLogger,
      production: false,
      retryPolicy: fastRetryPolicy,
      mediaRetryPolicy: fastRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;

    const runAndWait = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${root}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(res.status, 202);
      const accepted = await res.json() as { jobId: string };
      let status: { status: string; error?: string } | null = null;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        status = await (await fetch(`${root}/api/generate/${accepted.jobId}/status`)).json() as { status: string; error?: string };
        if (status.status === 'complete' || status.status === 'failed') break;
      }
      return status;
    };

    try {
      const extendPayload = videoPayload({
        modelId: 'meta/muse-video-2',
        ratio: '16:9',
        res: '720p',
        length: 10,
        prompt: 'The previous video is the input video. Continue seamlessly with @Image1, @Audio1, @Audio2, and @Audio3.',
        params: { task: 'extend' },
        extension: { sourceMode: 'tail_5s', includeSourceAudio: true },
        references: [
          { id: 'img-1', intent: 'image_reference', media: { provider: 'byteplus-tos', key: imageKey, contentType: 'image/png', size: 100, createdAt: new Date().toISOString() } },
          { id: 'vid-src', intent: 'source_video', media: { provider: 'byteplus-tos', key: sourceKey, contentType: 'video/mp4', size: 500, createdAt: new Date().toISOString() } },
          { id: 'aud-upload', intent: 'audio_reference', media: { provider: 'byteplus-tos', key: uploadedWavKey, contentType: 'audio/wav', size: 200, createdAt: new Date().toISOString() } },
          { id: 'vid-voice', intent: 'audio_reference', media: { provider: 'byteplus-tos', key: otherVideoKey, contentType: 'video/mp4', size: 400, createdAt: new Date().toISOString() } }
        ]
      });

      const status = await runAndWait(extendPayload);
      assert.equal(status?.status, 'complete', `unexpected status: ${JSON.stringify(status)}`);
      assert.deepEqual(seenPreprocessCalls, [{ sourceMode: 'tail_5s', targetRatio: '16:9' }]);

      // Verify deterministic reference ordering: source_video -> @Image1 -> @Audio1 (source) -> @Audio2 (uploaded WAV) -> @Audio3 (extracted video audio)
      const refs = seenAdapterRefs[0] ?? [];
      assert.equal(refs.length, 5);
      assert.equal(refs[0].intent, 'source_video');
      assert.match(refs[0].url, /-ext_tail\.mp4$/);
      assert.equal(refs[1].intent, 'image_reference');
      assert.equal(refs[1].url, `https://signed.example.test/${imageKey}`);
      assert.equal(refs[2].intent, 'audio_reference');
      assert.match(refs[2].url, /-ext_audio\.wav$/);
      assert.equal(refs[3].intent, 'audio_reference');
      assert.equal(refs[3].url, `https://signed.example.test/${uploadedWavKey}`);
      assert.equal(refs[4].intent, 'audio_reference');
      assert.match(refs[4].url, /-ref_audio_1\.wav$/);

      // Verify all 3 temp TOS objects (ext_tail, ext_audio, ref_audio_1) were cleaned up, while permanent output remains
      const tempUploads = uploadedKeys.filter((key) => /-(ext_tail|ext_audio|ref_audio_\d+)\.(mp4|wav)$/.test(key));
      assert.equal(tempUploads.length, 3);
      for (const key of tempUploads) {
        assert.equal(deletedKeys.includes(key), true, `expected temp key ${key} to be deleted after job completion`);
      }

      // Verify temp objects are ALSO cleaned up when provider fails
      failNextAdapter = true;
      const beforeFailDeleted = deletedKeys.length;
      const failStatus = await runAndWait(extendPayload);
      assert.equal(failStatus?.status, 'failed');
      assert.match(failStatus?.error ?? '', /Simulated provider failure/);
      assert.equal(deletedKeys.length - beforeFailDeleted, 3, 'expected all 3 temp keys to be deleted on provider failure');
      failNextAdapter = false;

      // Silent source video + includeSourceAudio: true + explicit audio refs fails fast without uploading temp TOS objects
      sourceIsSilent = true;
      const uploadsBeforeSilentConflict = uploadedKeys.length;
      const silentConflictStatus = await runAndWait(extendPayload);
      assert.equal(silentConflictStatus?.status, 'failed');
      assert.match(silentConflictStatus?.error ?? '', /no audio track.*@Audio1/i);
      assert.equal(uploadedKeys.length, uploadsBeforeSilentConflict, 'silent source conflict must fail before uploading temp objects');

      // Silent source video + includeSourceAudio: true + NO explicit audio refs succeeds gracefully
      const silentSoloStatus = await runAndWait(videoPayload({
        modelId: 'meta/muse-video-2',
        ratio: '16:9',
        res: '720p',
        length: 10,
        prompt: 'The previous video is the input video. Continue the silent shot.',
        params: { task: 'extend' },
        extension: { sourceMode: 'tail_5s', includeSourceAudio: true },
        references: [
          { id: 'vid-src', intent: 'source_video', media: { provider: 'byteplus-tos', key: sourceKey, contentType: 'video/mp4', size: 500, createdAt: new Date().toISOString() } }
        ]
      }));
      assert.equal(silentSoloStatus?.status, 'complete');
      assert.equal((seenAdapterRefs.at(-1) ?? []).length, 1);
      sourceIsSilent = false;

      // 128 MiB audio cap is enforced via pre-flight storage.headObject BEFORE video preprocessing/uploads even when client spoofs size: 1
      headObjectSizeOverride = 129 * 1024 * 1024;
      const preprocessBeforeOversized = seenPreprocessCalls.length;
      const uploadsBeforeOversized = uploadedKeys.length;
      const oversizedAudioStatus = await runAndWait({
        ...extendPayload,
        references: [
          { id: 'vid-src', intent: 'source_video', media: { provider: 'byteplus-tos', key: sourceKey, contentType: 'video/mp4', size: 500, createdAt: new Date().toISOString() } },
          { id: 'aud-spoof', intent: 'audio_reference', media: { provider: 'byteplus-tos', key: uploadedWavKey, contentType: 'audio/wav', size: 1, createdAt: new Date().toISOString() } }
        ]
      });
      assert.equal(oversizedAudioStatus?.status, 'failed');
      assert.match(oversizedAudioStatus?.error ?? '', /128 MiB/);
      assert.equal(seenPreprocessCalls.length, preprocessBeforeOversized, 'oversized uploaded audio must fail before video preprocessing');
      assert.equal(uploadedKeys.length, uploadsBeforeOversized, 'oversized uploaded audio must fail before uploading temp objects');
      headObjectSizeOverride = null;

      // Exact 128 MiB uploaded audio + required source audio / video-to-audio must fail BEFORE downloading or preprocessing videos
      headObjectSizeOverride = 128 * 1024 * 1024;
      const preprocessBeforeExhausted = seenPreprocessCalls.length;
      const exhaustedStatus = await runAndWait(extendPayload);
      assert.equal(exhaustedStatus?.status, 'failed');
      assert.match(exhaustedStatus?.error ?? '', /128 MiB/);
      assert.equal(seenPreprocessCalls.length, preprocessBeforeExhausted, 'exhausted audio budget must fail before video preprocessing');
      headObjectSizeOverride = null;

      // Non-Muse extend models: Grok defaults to full_video without ffmpeg preprocessing, HappyWan Prime defaults to tail_5s without injecting source audio
      const preprocessBeforeGrok = seenPreprocessCalls.length;
      const grokExtendStatus = await runAndWait(videoPayload({
        modelId: 'x-ai/grok-imagine-video',
        ratio: '16:9',
        res: '720p',
        length: 6,
        prompt: 'Continue the chase around the corner.',
        params: { task: 'extend' },
        references: [{ id: 'vid-src', intent: 'source_video', media: { provider: 'byteplus-tos', key: sourceKey, contentType: 'video/mp4', size: 500, createdAt: new Date().toISOString() } }]
      }));
      assert.equal(grokExtendStatus?.status, 'complete');
      assert.equal(seenPreprocessCalls.length, preprocessBeforeGrok, 'Grok full_video extend should presign source MP4 directly without preprocessing');
      assert.deepEqual((seenAdapterRefs.at(-1) ?? []).map((r) => [r.intent, r.url]), [['source_video', `https://signed.example.test/${sourceKey}`]]);

      const happyWanExtendStatus = await runAndWait(videoPayload({
        modelId: 'alibaba/happywan-prime',
        ratio: '16:9',
        res: '1080p',
        length: 6,
        prompt: 'Extend Video 1 seamlessly.',
        params: { task: 'extend' },
        references: [{ id: 'vid-src', intent: 'source_video', media: { provider: 'byteplus-tos', key: sourceKey, contentType: 'video/mp4', size: 500, createdAt: new Date().toISOString() } }]
      }));
      assert.equal(happyWanExtendStatus?.status, 'complete');
      assert.equal(seenPreprocessCalls.length, preprocessBeforeGrok + 1);
      const hwRefs = seenAdapterRefs.at(-1) ?? [];
      assert.equal(hwRefs.length, 1, 'HappyWan extend must not inject Muse @Audio1 source audio');
      assert.equal(hwRefs[0].intent, 'source_video');
      assert.match(hwRefs[0].url, /-ext_tail\.mp4$/);

      // Verify BytePlusTosStorageAdapter.headObject rejects missing Content-Length header
      const prevAk = process.env.BYTEPLUS_TOS_ACCESS_KEY_ID;
      const prevSk = process.env.BYTEPLUS_TOS_SECRET_ACCESS_KEY;
      process.env.BYTEPLUS_TOS_ACCESS_KEY_ID = 'test-ak';
      process.env.BYTEPLUS_TOS_SECRET_ACCESS_KEY = 'test-sk';
      try {
        const tosWithNoLength = new BytePlusTosStorageAdapter(
          testConfig().storage.byteplusTos,
          async () => new Response(null, { status: 200 })
        );
        await assert.rejects(
          tosWithNoLength.headObject({ key: uploadedWavKey }),
          /content-length/i
        );
      } finally {
        if (prevAk === undefined) delete process.env.BYTEPLUS_TOS_ACCESS_KEY_ID;
        else process.env.BYTEPLUS_TOS_ACCESS_KEY_ID = prevAk;
        if (prevSk === undefined) delete process.env.BYTEPLUS_TOS_SECRET_ACCESS_KEY;
        else process.env.BYTEPLUS_TOS_SECRET_ACCESS_KEY = prevSk;
      }
    } finally {
      await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('serves GET /api/openrouter/generations/:id/usage with strict ID validation and OpenRouter cost lookup', async () => {
    const prevKey = process.env.TEST_OPENROUTER_API_KEY;
    process.env.TEST_OPENROUTER_API_KEY = 'test-openrouter-secret';
    const seenAuth: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenAuth.push(new Headers(init?.headers).get('authorization') ?? '');
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-vid-abc123') {
        return jsonResponse({ data: { id: 'gen-vid-abc123', total_cost: 0.72, is_byok: false } });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-upstream-503') {
        return jsonResponse({ error: { code: 503, message: 'Overloaded' } }, 503);
      }
      return jsonResponse({ error: { code: 404, message: 'Not found' } }, 404);
    };
    const app = createTestApp({
      catalog,
      config: testConfig({ includeOpenRouter: true }),
      fetchImpl: mockFetch,
      logger: testLogger,
      retryPolicy: noRetryPolicy,
      mediaRetryPolicy: noRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const addr = tempServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;
    try {
      const okRes = await fetch(`${url}/api/openrouter/generations/gen-vid-abc123/usage`);
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), {
        ok: true,
        id: 'gen-vid-abc123',
        found: true,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.72 }
      });
      assert.equal(seenAuth[0], 'Bearer test-openrouter-secret');

      const missingRes = await fetch(`${url}/api/openrouter/generations/gen-missing-1/usage`);
      assert.equal(missingRes.status, 200);
      assert.deepEqual(await missingRes.json(), {
        ok: true,
        id: 'gen-missing-1',
        found: false
      });

      const upstreamRes = await fetch(`${url}/api/openrouter/generations/gen-upstream-503/usage`);
      assert.equal(upstreamRes.status, 503);

      const invalidRes = await fetch(`${url}/api/openrouter/generations/not-an-openrouter-id/usage`);
      assert.equal(invalidRes.status, 400);

      delete process.env.TEST_OPENROUTER_API_KEY;
      const callsBeforeMissingKey = seenAuth.length;
      const missingKeyRes = await fetch(`${url}/api/openrouter/generations/gen-vid-abc123/usage`);
      assert.equal(missingKeyRes.status, 500);
      assert.equal(((await missingKeyRes.json()) as { code?: string }).code, 'provider_config_error');
      assert.equal(seenAuth.length, callsBeforeMissingKey, 'missing API key must fail immediately without calling OpenRouter');
    } finally {
      await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
      if (prevKey === undefined) delete process.env.TEST_OPENROUTER_API_KEY;
      else process.env.TEST_OPENROUTER_API_KEY = prevKey;
    }
  });

  it('serves GET /api/providers/quotas with OpenRouter credits and budgets', async () => {
    const prevKey = process.env.TEST_OPENROUTER_API_KEY;
    process.env.TEST_OPENROUTER_API_KEY = 'test-openrouter-secret';
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://openrouter.example.test/api/v1/key') {
        return jsonResponse({
          data: {
            label: 'sk-or-v1-srv...123',
            limit: 100,
            limit_reset: 'weekly',
            limit_remaining: 40,
            usage: 60,
            usage_daily: 5,
            usage_weekly: 60,
            usage_monthly: 60,
            budgets: [
              {
                scope: 'workspace',
                budget_id: 'ws-bud-1',
                guardrail_id: null,
                limit_usd: 80,
                spend_usd: 55,
                remaining_usd: 25,
                reset_interval: 'monthly',
                resets_at: '2027-01-01T00:00:00.000Z',
                include_byok: false
              }
            ],
            effective_budget: {
              scope: 'workspace',
              budget_id: 'ws-bud-1',
              guardrail_id: null,
              limit_usd: 80,
              spend_usd: 55,
              remaining_usd: 25,
              reset_interval: 'monthly',
              resets_at: '2027-01-01T00:00:00.000Z',
              include_byok: false
            }
          }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/credits') {
        return jsonResponse({ data: { total_credits: 200, total_usage: 60 } });
      }
      return jsonResponse({ error: { message: 'Not found' } }, 404);
    };

    const app = createTestApp({
      catalog,
      config: testConfig({ includeOpenRouter: true }),
      fetchImpl: mockFetch,
      logger: testLogger,
      retryPolicy: noRetryPolicy,
      mediaRetryPolicy: noRetryPolicy
    });
    const tempServer = await new Promise<Server>((resolve) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const addr = tempServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}`;
    try {
      const res = await fetch(`${url}/api/providers/quotas`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = await res.json() as { ok: boolean; providers: Array<{ provider: string; status: string; effectiveRemainingUsd?: number; credits?: { remaining: number } }> };
      assert.equal(body.ok, true);
      assert.equal(body.providers.length, 1);
      assert.equal(body.providers[0].provider, 'openrouter');
      assert.equal(body.providers[0].status, 'ok');
      assert.equal(body.providers[0].credits?.remaining, 140);
      assert.equal(body.providers[0].effectiveRemainingUsd, 25);
    } finally {
      await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
      if (prevKey === undefined) delete process.env.TEST_OPENROUTER_API_KEY;
      else process.env.TEST_OPENROUTER_API_KEY = prevKey;
    }
  });

  it('checks generation cost and exposes providerTask and usage when a video job fails, retries, or is cancelled', async () => {
    const usageLookups: string[] = [];
    let mode: 'fail_after_task' | 'postgen_fail_and_retry' | 'refresh_provider_error' | 'cancel_inflight' = 'fail_after_task';
    let allowStorageUploads = false;

    const routeVideoAdapter: VideoGenerationAdapter = {
      async generate() {
        throw new Error('unused when generateTask is implemented');
      },
      async generateTask(input) {
        if (mode === 'fail_after_task') {
          input.onTaskCreated?.('gen-vid-fail-lookup-1');
          throw new VideoProviderError('Upstream video model rejected the input.');
        }
        if (mode === 'cancel_inflight') {
          input.onTaskCreated?.('gen-vid-cancel-lookup-1');
          await new Promise<void>((resolve) => {
            input.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('aborted');
        }
        if (mode === 'refresh_provider_error') {
          input.onTaskCreated?.('gen-vid-refresh-fail-1');
          return {
            providerTask: { provider: 'openrouter', taskId: 'gen-vid-refresh-fail-1', modelId: input.model.id },
            videoSource: { kind: 'url', url: 'https://openrouter.example.test/expired.mp4' },
            thumbnailSource: { kind: 'extract_from_video' }
          };
        }
        input.onTaskCreated?.('gen-vid-postgen-1');
        return {
          providerTask: { provider: 'openrouter', taskId: 'gen-vid-postgen-1', modelId: input.model.id },
          videoSource: { kind: 'inline', bytes: Buffer.from('fake mp4'), contentType: 'video/mp4' },
          thumbnailSource: { kind: 'extract_from_video' },
          durationSeconds: 5
        };
      },
      async downloadVideo(task) {
        if (task.videoSource.kind === 'inline') {
          return { bytes: task.videoSource.bytes, contentType: 'video/mp4', durationSeconds: task.durationSeconds };
        }
        throw new HttpStatusError('Signed video URL expired', 403);
      },
      async prepareThumbnail() {
        return { bytes: Buffer.from('fake jpg'), contentType: 'image/jpeg' };
      },
      async refreshCompletedTask(taskId, modelId) {
        throw new VideoProviderError('Video output removed by provider safety check.', {
          providerTask: { provider: 'openrouter', taskId, modelId },
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.42 },
          usageChecked: true
        });
      },
      async fetchGenerationUsage(generationId) {
        usageLookups.push(generationId);
        if (generationId === 'gen-vid-fail-lookup-1') {
          return { found: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.32 } };
        }
        if (generationId === 'gen-vid-postgen-1') {
          return { found: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.96 } };
        }
        if (generationId === 'gen-vid-cancel-lookup-1') {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { found: true, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.18 } };
        }
        return { found: false };
      }
    };

    const toggleableStorage: ObjectStorageAdapter = {
      async putObject(input: PutObjectInput) {
        if (!allowStorageUploads) throw new HttpStatusError('TOS unavailable', 503);
        return {
          provider: 'byteplus-tos',
          key: input.key,
          contentType: input.contentType,
          size: input.body.length,
          createdAt: new Date().toISOString(),
          bucket: 'lucidio-test',
          region: 'test-region'
        };
      },
      async getObject() { throw new Error('unused'); },
      async presignGet() { throw new Error('unused'); }
    };

    const openRouterModel = catalog.models.find((m) => m.provider === 'openrouter' && m.modality === 'video')!;
    const openRouterVideoPayload = () => videoPayload({
      modelId: openRouterModel.id,
      ratio: openRouterModel.capabilities.aspectRatios?.[0] ?? '16:9',
      res: openRouterModel.capabilities.resolutions?.[0] ?? '720p',
      length: openRouterModel.capabilities.durationSeconds?.values?.[0] ?? openRouterModel.capabilities.durationSeconds?.minimum ?? 5,
      fps: openRouterModel.capabilities.frameRates?.[0] ?? 24
    });

    const app = createTestApp({
      catalog,
      config: testConfig({ includeVideo: true, includeOpenRouter: true }),
      imageAdapter,
      videoAdapter: routeVideoAdapter,
      storageAdapter: toggleableStorage,
      logger: testLogger,
      retryPolicy: noRetryPolicy,
      mediaRetryPolicy: noRetryPolicy,
      production: false
    });
    const tempServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = tempServer.address();
    assert(address && typeof address === 'object');
    const root = `http://127.0.0.1:${address.port}`;

    type StatusWithCost = {
      status: string;
      error?: string;
      retryable?: boolean;
      providerTask?: { provider: string; taskId: string; modelId: string };
      usage?: { costUsd?: number; totalTokens: number };
      result?: { usage?: { costUsd?: number; totalTokens: number } };
    };

    try {
      // 1. Provider failure after task creation triggers fetchGenerationUsage and returns error + providerTask + usage.
      mode = 'fail_after_task';
      const failAccepted = await (await fetch(`${root}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(openRouterVideoPayload())
      })).json() as { jobId: string };
      let failStatus: StatusWithCost | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        failStatus = await (await fetch(`${root}/api/generate/${failAccepted.jobId}/status`)).json() as StatusWithCost;
        if (failStatus.status === 'failed') break;
      }
      assert.equal(failStatus?.status, 'failed');
      assert.equal(failStatus?.error, 'Upstream video model rejected the input');
      assert.equal(failStatus?.providerTask?.taskId, 'gen-vid-fail-lookup-1');
      assert.equal(failStatus?.usage?.costUsd, 0.32);
      assert(usageLookups.includes('gen-vid-fail-lookup-1'));

      // 2. Post-generation upload failure backfills missing usage onto checkpoint and preserves it through manual retry completion.
      mode = 'postgen_fail_and_retry';
      allowStorageUploads = false;
      const postgenAccepted = await (await fetch(`${root}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(openRouterVideoPayload())
      })).json() as { jobId: string };
      let postgenStatus: StatusWithCost | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        postgenStatus = await (await fetch(`${root}/api/generate/${postgenAccepted.jobId}/status`)).json() as StatusWithCost;
        if (postgenStatus.status === 'failed') break;
      }
      assert.equal(postgenStatus?.status, 'failed');
      assert.equal(postgenStatus?.retryable, true);
      assert.equal(postgenStatus?.providerTask?.taskId, 'gen-vid-postgen-1');
      assert.equal(postgenStatus?.usage?.costUsd, 0.96);

      allowStorageUploads = true;
      const retryRes = await fetch(`${root}/api/generate/${postgenAccepted.jobId}/retry`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      });
      assert.equal(retryRes.status, 202);
      let completedStatus: StatusWithCost | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        completedStatus = await (await fetch(`${root}/api/generate/${postgenAccepted.jobId}/status`)).json() as StatusWithCost;
        if (completedStatus.status === 'complete') break;
      }
      assert.equal(completedStatus?.status, 'complete');
      assert.equal(completedStatus?.usage?.costUsd, 0.96);
      assert.equal(completedStatus?.result?.usage?.costUsd, 0.96);

      // 3. URL-expiry refresh throwing VideoProviderError unwraps into a terminal provider failure with error and usage.
      mode = 'refresh_provider_error';
      const refreshAccepted = await (await fetch(`${root}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(openRouterVideoPayload())
      })).json() as { jobId: string };
      let refreshStatus: StatusWithCost | null = null;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        refreshStatus = await (await fetch(`${root}/api/generate/${refreshAccepted.jobId}/status`)).json() as StatusWithCost;
        if (refreshStatus.status === 'failed') break;
      }
      assert.equal(refreshStatus?.status, 'failed');
      assert.equal(refreshStatus?.retryable, false);
      assert.equal(refreshStatus?.error, 'Video output removed by provider safety check');
      assert.equal(refreshStatus?.usage?.costUsd, 0.42);

      // 4. Concurrent cancel requests (including one arriving after runner abort deletes activeJobs)
      // deduplicate the usage lookup and keep SSE open until the terminal cancelled event includes usage.
      mode = 'cancel_inflight';
      const cancelAccepted = await (await fetch(`${root}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(openRouterVideoPayload())
      })).json() as { jobId: string };
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const running = await (await fetch(`${root}/api/generate/${cancelAccepted.jobId}/status`)).json() as StatusWithCost;
        if (running.providerTask?.taskId === 'gen-vid-cancel-lookup-1') break;
      }
      const ssePromise = fetch(`${root}/api/generate/${cancelAccepted.jobId}/events`).then((res) => res.text());
      await new Promise((resolve) => setTimeout(resolve, 15));
      const cancelReq1 = fetch(`${root}/api/generate/${cancelAccepted.jobId}/cancel`, { method: 'POST' });
      // Delay the second cancel slightly so the aborted runner settles and removes activeJobs while lookup is still in flight.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const cancelReq2 = fetch(`${root}/api/generate/${cancelAccepted.jobId}/cancel`, { method: 'POST' });
      const [cancelRes1, cancelRes2, sseBody] = await Promise.all([cancelReq1, cancelReq2, ssePromise]);
      assert.equal(cancelRes1.status, 200);
      assert.equal(cancelRes2.status, 200);
      const sseEvents = sseBody
        .split('\n\n')
        .map((block) => block.split('\n').find((line) => line.startsWith('data: '))?.slice(6))
        .filter((line): line is string => Boolean(line))
        .map((line) => JSON.parse(line) as StatusWithCost);
      const terminalSseEvent = sseEvents.at(-1);
      assert.equal(terminalSseEvent?.status, 'cancelled');
      assert.equal(terminalSseEvent?.providerTask?.taskId, 'gen-vid-cancel-lookup-1');
      assert.equal(terminalSseEvent?.usage?.costUsd, 0.18);
      const cancelStatus = await (await fetch(`${root}/api/generate/${cancelAccepted.jobId}/status`)).json() as StatusWithCost;
      assert.equal(cancelStatus?.status, 'cancelled');
      assert.equal(cancelStatus?.providerTask?.taskId, 'gen-vid-cancel-lookup-1');
      assert.equal(cancelStatus?.usage?.costUsd, 0.18);
      assert.equal(usageLookups.filter((id) => id === 'gen-vid-cancel-lookup-1').length, 1);
    } finally {
      await new Promise<void>((resolve, reject) => tempServer.close((error) => error ? reject(error) : resolve()));
    }
  });
});
