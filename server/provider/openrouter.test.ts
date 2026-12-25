import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadModelCatalog, type ModelCatalogEntry } from '../modelCatalog.js';
import type { OpenRouterConfig } from '../providerConfig.js';
import { HttpStatusError, type RetryPolicy } from '../retry.js';
import type { VideoThumbnail } from './videoThumbnail.js';
import { buildCreateRequestBody, OpenRouterVideoAdapter } from './openRouterVideoAdapter.js';
import { VideoProviderError } from './videoAdapter.js';

const catalog = loadModelCatalog();
const openRouterConfig: OpenRouterConfig = {
  baseUrl: 'https://openrouter.example.test',
  apiKeyEnv: 'TEST_OPENROUTER_API_KEY',
  siteUrl: 'https://lucidio.example.test',
  appName: 'Lucidio Test'
};
process.env.TEST_OPENROUTER_API_KEY = 'test-openrouter-secret';

const fastRetry: RetryPolicy = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5, factor: 2, jitter: 0 };

function model(id: string): ModelCatalogEntry {
  const found = catalog.models.find((entry) => entry.id === id);
  assert.ok(found, `catalog is missing ${id}`);
  return found;
}

const stubThumbnail = async (): Promise<VideoThumbnail> => ({
  bytes: Buffer.from('thumb-webp'),
  contentType: 'image/webp',
  width: 320,
  height: 180
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('OpenRouterVideoAdapter (/api/v1/videos)', () => {
  it('runs meta/muse-video-2 end-to-end with input_references, regional polling_url, unsigned_urls download, and thumbnail extraction', async () => {
    const mp4 = Buffer.from('muse-video-2-mp4');
    const requests: Array<{ url: string; method: string; auth?: string; referer?: string; title?: string; body?: Record<string, unknown> }> = [];
    let polls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      requests.push({
        url,
        method,
        auth: headers.get('authorization') ?? undefined,
        referer: headers.get('http-referer') ?? undefined,
        title: headers.get('x-title') ?? undefined,
        body
      });
      if (url === 'https://openrouter.example.test/api/v1/videos' && method === 'POST') {
        return jsonResponse({
          id: 'gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt',
          polling_url: 'https://eu.openrouter.example.test/api/v1/videos/gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://eu.openrouter.example.test/api/v1/videos/gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt' && method === 'GET') {
        polls += 1;
        if (polls === 1) {
          return jsonResponse({
            id: 'gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt',
            polling_url: url,
            status: 'in_progress',
            status_detail: 'generating',
            progress: 45
          });
        }
        return jsonResponse({
          id: 'gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt',
          polling_url: url,
          status: 'completed',
          output: { duration: 12 },
          unsigned_urls: ['https://eu.openrouter.example.test/api/v1/videos/gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt/content?index=0'],
          urls: ['https://signed-storage.example.test/video.mp4'],
          usage: { cost: 0.96, is_byok: false }
        });
      }
      if (url === 'https://eu.openrouter.example.test/api/v1/videos/gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt/content?index=0') {
        return new Response(mp4, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(mp4.length) } });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });
    const taskIds: string[] = [];
    const result = await adapter.generate({
      model: model('meta/muse-video-2'),
      endpointId: 'meta/muse-video-2',
      prompt: 'A stylish product commercial with synchronized sound',
      params: { resolution: '720p', ratio: '16:9', duration: 12, task: 'edit' },
      references: [
        { generationId: 'img-1', intent: 'image_reference', url: 'https://tos.example.test/ref.png', contentType: 'image/png', kind: 'image' },
        { generationId: 'vid-1', intent: 'source_video', url: 'https://tos.example.test/src.mp4', contentType: 'video/mp4', kind: 'video' }
      ],
      onTaskCreated: (id) => taskIds.push(id)
    });

    assert.deepEqual(result.video.bytes, mp4);
    assert.equal(result.video.contentType, 'video/mp4');
    assert.equal(result.video.durationSeconds, 12);
    assert.equal(result.thumbnail.contentType, 'image/webp');
    assert.equal(result.thumbnail.width, 320);
    assert.equal(result.providerTask.provider, 'openrouter');
    assert.equal(result.providerTask.taskId, 'gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt');
    assert.equal(result.providerTask.modelId, 'meta/muse-video-2');
    assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.96 });
    assert.equal(requests.some((req) => req.url.includes('/api/v1/generation?')), false, 'should not query /api/v1/generation when poll response already provides cost');
    assert.deepEqual(taskIds, ['gen-vid-1789480874-Ab3dEf9hIjKlMnOpQrSt']);

    const post = requests.find((req) => req.method === 'POST');
    assert.equal(post?.auth, 'Bearer test-openrouter-secret');
    assert.equal(post?.referer, 'https://lucidio.example.test');
    assert.equal(post?.title, 'Lucidio Test');
    assert.deepEqual(post?.body, {
      model: 'meta/muse-video-2',
      prompt: 'A stylish product commercial with synchronized sound',
      resolution: '720p',
      aspect_ratio: '16:9',
      duration: 12,
      task: 'edit',
      input_references: [
        { type: 'image_url', image_url: { url: 'https://tos.example.test/ref.png' } },
        { type: 'video_url', video_url: { url: 'https://tos.example.test/src.mp4' } }
      ]
    });

    const contentReq = requests.find((req) => req.url.includes('/content?index=0'));
    assert.equal(contentReq?.auth, 'Bearer test-openrouter-secret');
  });

  it('sends meta/muse-video-2 task=extend with video_url, image_url, and ordered audio_url references and omits rejected fields', async () => {
    const mp4 = Buffer.from('muse-video-2-extended-mp4');
    let postBody: Record<string, unknown> | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://openrouter.example.test/api/v1/videos' && init?.method === 'POST') {
        postBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          id: 'gen-vid-ext-1',
          polling_url: 'https://openrouter.example.test/api/v1/videos/gen-vid-ext-1',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-ext-1') {
        return jsonResponse({
          id: 'gen-vid-ext-1',
          status: 'completed',
          output: { duration: 10 },
          unsigned_urls: ['https://openrouter.example.test/api/v1/videos/gen-vid-ext-1/content?index=0']
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-ext-1/content?index=0') {
        return new Response(mp4, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });
    const result = await adapter.generate({
      model: model('meta/muse-video-2'),
      endpointId: 'meta/muse-video-2',
      prompt: 'The previous video is the input video. Continue it seamlessly from its last frame with @Image1 and @Audio1.',
      params: { resolution: '720p', ratio: '16:9', duration: 10, task: 'extend' },
      references: [
        { generationId: 'vid-1', intent: 'source_video', url: 'https://tos.example.test/tail5s.mp4', contentType: 'video/mp4', kind: 'video' },
        { generationId: 'img-1', intent: 'image_reference', url: 'https://tos.example.test/char.png', contentType: 'image/png', kind: 'image' },
        { generationId: 'vid-1:audio', intent: 'audio_reference', url: 'https://tos.example.test/source.wav', contentType: 'audio/wav', kind: 'audio' },
        { generationId: 'aud-2', intent: 'audio_reference', url: 'https://tos.example.test/voice.mp3', contentType: 'audio/mpeg', kind: 'audio' }
      ]
    });

    assert.deepEqual(result.video.bytes, mp4);
    assert.equal(result.video.durationSeconds, 10);
    assert.deepEqual(postBody, {
      model: 'meta/muse-video-2',
      prompt: 'The previous video is the input video. Continue it seamlessly from its last frame with @Image1 and @Audio1.',
      resolution: '720p',
      aspect_ratio: '16:9',
      duration: 10,
      task: 'extend',
      input_references: [
        { type: 'video_url', video_url: { url: 'https://tos.example.test/tail5s.mp4' } },
        { type: 'image_url', image_url: { url: 'https://tos.example.test/char.png' } },
        { type: 'audio_url', audio_url: { url: 'https://tos.example.test/source.wav' } },
        { type: 'audio_url', audio_url: { url: 'https://tos.example.test/voice.mp3' } }
      ]
    });
    assert.equal('frame_images' in (postBody ?? {}), false);
    assert.equal('generate_audio' in (postBody ?? {}), false);
    assert.equal('seed' in (postBody ?? {}), false);
  });

  it('runs alibaba/wan-3.0 with frame_images, seed, and generate_audio=false through the same adapter', async () => {
    const mp4 = Buffer.from('wan-3-0-mp4');
    let postBody: Record<string, unknown> | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === 'https://openrouter.example.test/api/v1/videos' && method === 'POST') {
        postBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          id: 'gen-vid-wan-1',
          polling_url: 'https://openrouter.example.test/api/v1/videos/gen-vid-wan-1',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-wan-1') {
        return jsonResponse({
          id: 'gen-vid-wan-1',
          status: 'completed',
          unsigned_urls: ['https://openrouter.example.test/api/v1/videos/gen-vid-wan-1/content?index=0']
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-wan-1/content?index=0') {
        return new Response(mp4, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });
    const result = await adapter.generate({
      model: model('alibaba/wan-3.0'),
      endpointId: 'alibaba/wan-3.0',
      prompt: 'Smooth transition between day and night',
      params: { resolution: '1080p', ratio: '9:16', duration: 8, generate_audio: false, seed: 42 },
      references: [
        { generationId: 'f1', intent: 'first_frame', url: 'https://tos.example.test/first.jpg', contentType: 'image/jpeg', kind: 'image' },
        { generationId: 'f2', intent: 'last_frame', url: 'https://tos.example.test/last.jpg', contentType: 'image/jpeg', kind: 'image' }
      ]
    });

    assert.deepEqual(result.video.bytes, mp4);
    assert.deepEqual(postBody, {
      model: 'alibaba/wan-3.0',
      prompt: 'Smooth transition between day and night',
      resolution: '1080p',
      aspect_ratio: '9:16',
      duration: 8,
      generate_audio: false,
      seed: 42,
      frame_images: [
        { type: 'image_url', image_url: { url: 'https://tos.example.test/first.jpg' }, frame_type: 'first_frame' },
        { type: 'image_url', image_url: { url: 'https://tos.example.test/last.jpg' }, frame_type: 'last_frame' }
      ]
    });
  });

  it('downloads signed urls without sending Authorization and falls back from untrusted polling_url hosts', async () => {
    const mp4 = Buffer.from('signed-mp4');
    const seen: Array<{ url: string; auth: string | null; redirect?: RequestInit['redirect'] }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push({ url, auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
      if (url === 'https://openrouter.example.test/api/v1/videos' && init?.method === 'POST') {
        return jsonResponse({
          id: 'job-sec-1',
          polling_url: 'https://evil.attacker.test/api/v1/videos/job-sec-1',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/job-sec-1') {
        return jsonResponse({
          id: 'job-sec-1',
          status: 'completed',
          urls: ['https://cdn-signed.external.test/media/job-sec-1.mp4']
        });
      }
      if (url === 'https://cdn-signed.external.test/media/job-sec-1.mp4') {
        return new Response(mp4, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });
    const result = await adapter.generate({
      model: model('meta/muse-video-2'),
      endpointId: 'meta/muse-video-2',
      prompt: 'security check',
      params: { resolution: '720p', ratio: '16:9', duration: 5 },
      references: []
    });

    assert.deepEqual(result.video.bytes, mp4);
    assert.equal(seen.some((req) => req.url.includes('evil.attacker.test')), false, 'must never poll untrusted polling_url');
    const signedReq = seen.find((req) => req.url === 'https://cdn-signed.external.test/media/job-sec-1.mp4');
    assert.ok(signedReq);
    assert.equal(signedReq.auth, null, 'must never send OpenRouter Bearer token to external signed URL');
    assert.equal(signedReq.redirect, 'follow');
  });

  it('retries transient poll errors, supports refreshCompletedTask on cached regional polling_url, and surfaces failed jobs as VideoProviderError', async () => {
    let pollAttempts = 0;
    const polledUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://openrouter.example.test/api/v1/videos' && init?.method === 'POST') {
        return jsonResponse({
          id: 'job-retry-1',
          polling_url: 'https://us.openrouter.example.test/api/v1/videos/job-retry-1',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://us.openrouter.example.test/api/v1/videos/job-retry-1') {
        polledUrls.push(url);
        pollAttempts += 1;
        if (pollAttempts === 1) return jsonResponse({ error: { message: 'Temporary overload' } }, 503);
        return jsonResponse({
          id: 'job-retry-1',
          status: 'completed',
          unsigned_urls: [`https://us.openrouter.example.test/api/v1/videos/job-retry-1/content?index=0&v=${pollAttempts}`]
        });
      }
      if (url.startsWith('https://us.openrouter.example.test/api/v1/videos/job-retry-1/content')) {
        return new Response('gone', { status: 410 });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });
    const completed = await adapter.generateTask({
      model: model('meta/muse-video-2'),
      endpointId: 'meta/muse-video-2',
      prompt: 'retry test',
      params: {},
      references: []
    });
    assert.equal(pollAttempts, 2);
    assert.equal(completed.videoSource.kind, 'url');
    await assert.rejects(adapter.downloadVideo(completed), (err: unknown) => err instanceof HttpStatusError && err.status === 410);

    const refreshed = await adapter.refreshCompletedTask('job-retry-1', 'meta/muse-video-2');
    assert.equal(polledUrls.every((u) => u.startsWith('https://us.openrouter.example.test/')), true);
    assert.equal(refreshed.videoSource.kind, 'url');
    assert.match(refreshed.videoSource.url, /v=3$/);

    const failingFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/api/v1/videos') && init?.method === 'POST') {
        return jsonResponse({ id: 'job-fail-1', polling_url: 'https://openrouter.example.test/api/v1/videos/job-fail-1', status: 'pending' }, 202);
      }
      return jsonResponse({
        id: 'job-fail-1',
        status: 'failed',
        error: 'Safety policy rejected prompt (request_id: req_999) https://secret.example/x'
      });
    };
    const failingAdapter = new OpenRouterVideoAdapter(openRouterConfig, failingFetch, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      pollRetryPolicy: fastRetry
    });
    await assert.rejects(
      failingAdapter.generateTask({
        model: model('meta/muse-video-2'),
        endpointId: 'meta/muse-video-2',
        prompt: 'blocked',
        params: {},
        references: []
      }),
      (err: unknown) => err instanceof VideoProviderError
        && !err.publicMessage.includes('req_999')
        && !err.publicMessage.includes('secret.example')
        && err.publicMessage.includes('Safety policy rejected prompt')
    );
  });

  it('builds exact provider.options passthroughs, quality tiers, auto durations, and task omissions across OpenRouter models', () => {
    const srcVid = { generationId: 'v1', intent: 'source_video' as const, url: 'https://tos.example.test/src.mp4', contentType: 'video/mp4', kind: 'video' as const };

    // Table-driven passthrough coverage across all 6 upstream provider routing shapes (flat, nested, sendDefault vs omit-default)
    const passthroughCases: Array<{
      modelId: string;
      params: Record<string, string | number | boolean>;
      expectedProvider?: Record<string, unknown>;
      omittedKeys?: string[];
    }> = [
      {
        modelId: 'bytedance/seedance-2.6',
        params: { resolution: '4K', ratio: '21:9', duration: -1, generate_audio: true, seed: 77, omni_reference_task_type: 'auto', watermark: false },
        expectedProvider: { options: { seed: { watermark: false }, byteplus: { watermark: false } } }
      },
      {
        modelId: 'bytedance/seedance-2.6',
        params: { resolution: '1080p', ratio: '16:9', duration: -1, omni_reference_task_type: 'edit', watermark: true },
        expectedProvider: { options: { seed: { omni_reference_task_type: 'edit', watermark: true }, byteplus: { omni_reference_task_type: 'edit', watermark: true } } },
        omittedKeys: ['aspect_ratio']
      },
      {
        modelId: 'alibaba/happywan-prime',
        params: { resolution: '4K', ratio: '16:9', duration: 30, task: 'generate', dynamic_range: 'hdr' },
        expectedProvider: { options: { alibaba: { dynamic_range: 'hdr' } } }
      },
      {
        modelId: 'alibaba/happywan-prime',
        params: { resolution: '1080p', ratio: '16:9', duration: 15, task: 'generate', dynamic_range: 'sdr' }
      },
      {
        modelId: 'black-forest-labs/flux-3-video',
        params: { resolution: '720p', ratio: '9:21', duration: 6, generate_audio: false, draft: true, safety_tolerance: 4 },
        expectedProvider: { options: { 'black-forest-labs': { draft: true, safety_tolerance: 4 } } }
      },
      {
        modelId: 'black-forest-labs/flux-3-video',
        params: { resolution: '1080p', ratio: '16:9', duration: 6, draft: false, safety_tolerance: 2 }
      },
      {
        modelId: 'google/veo-3.1',
        params: { resolution: '4K', ratio: '16:9', duration: 6, seed: 101, negative_prompt: 'blurry, low quality', enhance_prompt: false, person_generation: 'disallow' },
        expectedProvider: { options: { 'google-vertex': { parameters: { negativePrompt: 'blurry, low quality', enhancePrompt: false, personGeneration: 'disallow' } } } }
      },
      {
        modelId: 'google/veo-3.1-lite',
        params: { resolution: '720p', ratio: '16:9', duration: 4, negative_prompt: '   ', enhance_prompt: true, person_generation: 'default' }
      },
      {
        modelId: 'heygen/heygen-video-1',
        params: { resolution: '768p', ratio: '16:9', duration: 10, seed: 55, prompt_enhancement: 'ultraquality' },
        expectedProvider: { options: { heygen: { prompt_enhancement: 'ultraquality' } } },
        omittedKeys: ['generate_audio']
      },
      {
        modelId: 'minimax/hailuo-3',
        params: { resolution: '2K', ratio: '16:9', duration: 5, generate_audio: true, aigc_watermark: true },
        expectedProvider: { options: { minimax: { aigc_watermark: true } } }
      },
      {
        modelId: 'runway/gen-4.5',
        params: { resolution: '720p', ratio: '16:9', duration: 5, seed: 9, public_figure_threshold: 'low' },
        expectedProvider: { options: { runway: { contentModeration: { publicFigureThreshold: 'low' } } } },
        omittedKeys: ['generate_audio']
      }
    ];

    for (const tc of passthroughCases) {
      const body = buildCreateRequestBody({ model: model(tc.modelId), endpointId: tc.modelId, prompt: 'test shot', params: tc.params, references: [] });
      if (tc.expectedProvider) assert.deepEqual(body.provider, tc.expectedProvider, tc.modelId);
      else assert.equal('provider' in body, false, `${tc.modelId} should omit default provider options`);
      for (const key of tc.omittedKeys ?? []) assert.equal(key in body, false, `${tc.modelId} should omit ${key}`);
    }

    // FLUX 3.1 Video: quality tier + mixed image/video/audio input_references
    const flux31 = buildCreateRequestBody({
      model: model('black-forest-labs/flux-3-1-video'),
      endpointId: 'black-forest-labs/flux-3-1-video',
      prompt: 'Studio commercial cut',
      params: { resolution: '2K', ratio: '2:1', duration: 10, quality: 'low' },
      references: [
        { generationId: 'i1', intent: 'image_reference', url: 'https://tos.example.test/i1.png', contentType: 'image/png', kind: 'image' },
        srcVid,
        { generationId: 'a1', intent: 'audio_reference', url: 'https://tos.example.test/a1.wav', contentType: 'audio/wav', kind: 'audio' }
      ]
    });
    assert.deepEqual(flux31, {
      model: 'black-forest-labs/flux-3-1-video',
      prompt: 'Studio commercial cut',
      resolution: '2K',
      aspect_ratio: '2:1',
      duration: 10,
      quality: 'low',
      input_references: [
        { type: 'image_url', image_url: { url: 'https://tos.example.test/i1.png' } },
        { type: 'video_url', video_url: { url: 'https://tos.example.test/src.mp4' } },
        { type: 'audio_url', audio_url: { url: 'https://tos.example.test/a1.wav' } }
      ]
    });

    // Task omissions: xAI edit/extend & HappyWan edit/extend
    assert.deepEqual(buildCreateRequestBody({
      model: model('x-ai/grok-imagine-video'),
      endpointId: 'x-ai/grok-imagine-video',
      prompt: 'Metallic jacket',
      params: { resolution: '720p', ratio: '5:2', duration: 5, generate_audio: true, task: 'edit' },
      references: [srcVid]
    }), {
      model: 'x-ai/grok-imagine-video',
      prompt: 'Metallic jacket',
      task: 'edit',
      input_references: [{ type: 'video_url', video_url: { url: 'https://tos.example.test/src.mp4' } }]
    });

    assert.deepEqual(buildCreateRequestBody({
      model: model('x-ai/grok-imagine-video'),
      endpointId: 'x-ai/grok-imagine-video',
      prompt: 'Continue chase',
      params: { resolution: '720p', ratio: '16:9', duration: 6, generate_audio: false, task: 'extend' },
      references: [srcVid]
    }), {
      model: 'x-ai/grok-imagine-video',
      prompt: 'Continue chase',
      duration: 6,
      task: 'extend',
      input_references: [{ type: 'video_url', video_url: { url: 'https://tos.example.test/src.mp4' } }]
    });

    assert.deepEqual(buildCreateRequestBody({
      model: model('alibaba/happywan-prime'),
      endpointId: 'alibaba/happywan-prime',
      prompt: 'Clay style',
      params: { resolution: '1080p', ratio: '16:9', duration: 5, generate_audio: true, task: 'edit' },
      references: [srcVid]
    }), {
      model: 'alibaba/happywan-prime',
      prompt: 'Clay style',
      resolution: '1080p',
      generate_audio: true,
      task: 'edit',
      input_references: [{ type: 'video_url', video_url: { url: 'https://tos.example.test/src.mp4' } }]
    });
  });

  it('falls back to GET /api/v1/generation?id=<generation_id> with retry when poll response omits usage.cost or BYOK upstream cost', async () => {
    const seenUrls: string[] = [];
    let genAttempts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === 'https://openrouter.example.test/api/v1/videos' && init?.method === 'POST') {
        return jsonResponse({
          id: 'gen-vid-cost-fallback',
          polling_url: 'https://openrouter.example.test/api/v1/videos/gen-vid-cost-fallback',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-cost-fallback') {
        return jsonResponse({
          id: 'gen-vid-cost-fallback',
          generation_id: 'gen-cost_lookup-42',
          status: 'completed',
          unsigned_urls: ['https://openrouter.example.test/api/v1/videos/gen-vid-cost-fallback/content?index=0'],
          usage: { cost: 0, is_byok: true }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-cost_lookup-42') {
        genAttempts += 1;
        if (genAttempts === 1) return jsonResponse({ error: { message: 'Temporary overload' } }, 503);
        return jsonResponse({
          data: {
            id: 'gen-cost_lookup-42',
            total_cost: 0.015,
            is_byok: true,
            upstream_inference_cost: 0.48
          }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });
    const completed = await adapter.generateTask({
      model: model('meta/muse-video-2'),
      endpointId: 'meta/muse-video-2',
      prompt: 'fallback cost test',
      params: {},
      references: []
    });

    assert.equal(genAttempts, 2);
    assert.equal(completed.providerTask.generationId, 'gen-cost_lookup-42');
    assert.deepEqual(completed.usage, {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0.015,
      isByok: true,
      upstreamCostUsd: 0.48
    });
    assert.equal(seenUrls.includes('https://openrouter.example.test/api/v1/generation?id=gen-cost_lookup-42'), true);
  });

  it('fetches generation usage via /api/v1/generation with fallback to /api/v1/videos, resolved generation_id, and transient error propagation', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-byok-1') {
        return jsonResponse({
          data: {
            id: 'gen-byok-1',
            total_cost: 0,
            is_byok: true,
            upstream_inference_cost: 0.32
          }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-vid-only-1') {
        return jsonResponse({ error: { code: 404, message: 'Not found' } }, 404);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-only-1') {
        return jsonResponse({
          id: 'gen-vid-only-1',
          status: 'completed',
          usage: { cost: 1.2, is_byok: false }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-vid-resolved-1') {
        return jsonResponse({ error: { code: 404, message: 'Not found' } }, 404);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-resolved-1') {
        return jsonResponse({
          id: 'gen-vid-resolved-1',
          generation_id: 'gen-canonical-99',
          status: 'completed',
          usage: { cost: null, is_byok: false }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-canonical-99') {
        return jsonResponse({
          data: { id: 'gen-canonical-99', total_cost: 0.64, is_byok: false }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-vid-zero-clobber-1') {
        return jsonResponse({
          data: { id: 'gen-vid-zero-clobber-1', total_cost: 0, is_byok: false }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-zero-clobber-1') {
        return jsonResponse({
          id: 'gen-vid-zero-clobber-1',
          status: 'failed',
          usage: { cost: 0.45, is_byok: false }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-vid-neterr-1') {
        return jsonResponse({ error: { code: 404, message: 'Not found' } }, 404);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-neterr-1') {
        throw new TypeError('fetch failed');
      }
      return jsonResponse({ error: { code: 404, message: 'Not found' } }, 404);
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl);

    const byok = await adapter.fetchGenerationUsage('gen-byok-1');
    assert.deepEqual(byok, {
      found: true,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, isByok: true, upstreamCostUsd: 0.32 }
    });

    const vidFallback = await adapter.fetchGenerationUsage('gen-vid-only-1');
    assert.deepEqual(vidFallback, {
      found: true,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 1.2 }
    });

    const resolvedFallback = await adapter.fetchGenerationUsage('gen-vid-resolved-1');
    assert.deepEqual(resolvedFallback, {
      found: true,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.64 }
    });

    const zeroDoesNotClobber = await adapter.fetchGenerationUsage('gen-vid-zero-clobber-1');
    assert.deepEqual(zeroDoesNotClobber, {
      found: true,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.45 }
    });

    await assert.rejects(adapter.fetchGenerationUsage('gen-vid-neterr-1'), /failed before HTTP response/);

    const missing = await adapter.fetchGenerationUsage('gen-missing-99');
    assert.deepEqual(missing, { found: false });
  });

  it('checks /api/v1/generation cost on failed video jobs (even when poll reports cost 0) and extracts metadata.raw error messages', async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === 'https://openrouter.example.test/api/v1/videos' && init?.method === 'POST') {
        return jsonResponse({
          id: 'gen-vid-fail-cost-1',
          polling_url: 'https://openrouter.example.test/api/v1/videos/gen-vid-fail-cost-1',
          status: 'pending'
        }, 202);
      }
      if (url === 'https://openrouter.example.test/api/v1/videos/gen-vid-fail-cost-1') {
        return jsonResponse({
          id: 'gen-vid-fail-cost-1',
          generation_id: 'gen-fail-canonical-77',
          status: 'failed',
          error: {
            message: 'Provider returned error',
            metadata: {
              raw: JSON.stringify({ error: { message: 'Prompt rejected by upstream safety filter. request_id=req_999' } })
            }
          },
          usage: { cost: 0, is_byok: false }
        });
      }
      if (url === 'https://openrouter.example.test/api/v1/generation?id=gen-fail-canonical-77') {
        return jsonResponse({
          data: {
            id: 'gen-fail-canonical-77',
            total_cost: 0.45,
            is_byok: false
          }
        });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new OpenRouterVideoAdapter(openRouterConfig, fetchImpl, {
      pollIntervalMs: 1,
      pollTimeoutMs: 500,
      extractThumbnail: stubThumbnail,
      retryPolicy: fastRetry,
      pollRetryPolicy: fastRetry
    });

    let caught: unknown;
    try {
      await adapter.generateTask({
        model: model('meta/muse-video-2'),
        endpointId: 'meta/muse-video-2',
        prompt: 'unsafe test prompt',
        params: {},
        references: []
      });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof VideoProviderError, 'expected VideoProviderError');
    assert.equal(caught.publicMessage, 'Prompt rejected by upstream safety filter');
    assert.equal(caught.usageChecked, true);
    assert.deepEqual(caught.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.45 });
    assert.deepEqual(caught.providerTask, {
      provider: 'openrouter',
      taskId: 'gen-vid-fail-cost-1',
      modelId: 'meta/muse-video-2',
      generationId: 'gen-fail-canonical-77'
    });
    assert.equal(seenUrls.includes('https://openrouter.example.test/api/v1/generation?id=gen-fail-canonical-77'), true);
  });
});
