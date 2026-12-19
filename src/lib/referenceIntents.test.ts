import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Generation, GenerationControls, ModelCatalog, ModelCatalogEntry } from '../types';
import { normalizeControls, supportsAudio, supportsAudioToggle, supportsSeed } from './modelCatalog';
import { referenceIntentOptions, resolveReferenceIntent, validateVideoReferenceCombination } from './referenceIntents';

const seedanceModel: ModelCatalogEntry = {
  id: 'dreamina-seedance-2-5-260628',
  displayName: 'Dreamina Seedance 2.5',
  provider: 'byteplus',
  family: 'seedance',
  modality: 'video',
  endpoint: '/api/v3/contents/generations/tasks',
  capabilities: {
    tasks: ['text-to-video', 'image-to-video-first-frame', 'image-to-video-first-and-last-frames', 'multimodal-reference-to-video', 'video-modification'],
    referenceIntents: ['image_reference', 'first_frame', 'last_frame', 'source_video']
  },
  parameters: []
};

const videoGeneration: Generation = {
  id: 'g-video',
  type: 'video',
  prompt: 'previous shot',
  modelId: seedanceModel.id,
  ratio: '16:9',
  res: '720p',
  length: 5,
  fps: 24,
  camera: false,
  audio: true,
  guidance: 7,
  seed: '',
  pal: 0,
  preferred: false,
  createdAt: new Date().toISOString(),
  media: {
    provider: 'byteplus-tos',
    key: 'generations/job_1/0123456789abcdef01234567-video.mp4',
    contentType: 'video/mp4',
    size: 100,
    createdAt: new Date().toISOString(),
    kind: 'video',
    role: 'primary',
    thumbnail: {
      provider: 'byteplus-tos',
      key: 'generations/job_1/0123456789abcdef01234567-thumb.jpg',
      contentType: 'image/jpeg',
      size: 20,
      createdAt: new Date().toISOString(),
      kind: 'image',
      role: 'thumbnail'
    }
  }
};

const museModel: ModelCatalogEntry = {
  id: 'meta/muse-video-2',
  displayName: 'Muse Video 2',
  provider: 'openrouter',
  family: 'muse',
  modality: 'video',
  endpoint: '/api/v1/videos',
  capabilities: {
    tasks: ['text-to-video', 'multimodal-reference-to-video', 'video-modification', 'video-extension'],
    resolutions: ['720p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    frameRates: [24],
    durationSeconds: { minimum: 4, maximum: 30 },
    maxReferenceImages: 20,
    maxReferenceVideos: 5,
    referenceIntents: ['image_reference', 'source_video'],
    audio: true
  },
  parameters: [
    { name: 'prompt', type: 'string', required: true },
    { name: 'resolution', type: 'string', enum: ['720p'], default: '720p' },
    { name: 'ratio', type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], default: '16:9' },
    { name: 'duration', type: 'integer', minimum: 4, maximum: 30, default: 5 },
    { name: 'task', type: 'string', enum: ['generate', 'edit', 'extend'], default: 'generate' }
  ]
};

const wanModel: ModelCatalogEntry = {
  id: 'alibaba/wan-3.0',
  displayName: 'Wan 3.0',
  provider: 'openrouter',
  family: 'wan',
  modality: 'video',
  endpoint: '/api/v1/videos',
  capabilities: {
    tasks: ['text-to-video', 'image-to-video-first-frame', 'image-to-video-first-and-last-frames', 'multimodal-reference-to-video', 'video-reference'],
    resolutions: ['480p', '720p', '1080p'],
    aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
    frameRates: [24],
    durationSeconds: { minimum: 2, maximum: 30 },
    maxReferenceImages: 10,
    referenceIntents: ['image_reference', 'first_frame', 'last_frame', 'source_video'],
    audio: true
  },
  parameters: [
    { name: 'prompt', type: 'string', required: true },
    { name: 'resolution', type: 'string', enum: ['480p', '720p', '1080p'], default: '1080p' },
    { name: 'ratio', type: 'string', enum: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'], default: '16:9' },
    { name: 'duration', type: 'integer', minimum: 2, maximum: 30, default: 5 },
    { name: 'generate_audio', type: 'boolean', default: true },
    { name: 'seed', type: 'integer', minimum: 0, maximum: 2147483647 }
  ]
};

const imageGeneration: Generation = {
  ...videoGeneration,
  id: 'g-image',
  type: 'image',
  media: {
    provider: 'byteplus-tos',
    key: 'generations/job_1/0123456789abcdef01234567-img.png',
    contentType: 'image/png',
    size: 50,
    createdAt: new Date().toISOString(),
    kind: 'image',
    role: 'primary'
  }
};

describe('referenceIntents', () => {
  it('offers first_frame for completed video generations that have a thumbnail image', () => {
    assert.deepEqual(referenceIntentOptions(seedanceModel, videoGeneration), [
      'source_video',
      'first_frame',
      'last_frame',
      'image_reference'
    ]);
  });

  it('coerces stale stored intents when switching between Wan 3.0 and Muse Video 2', () => {
    assert.deepEqual(referenceIntentOptions(museModel, imageGeneration), ['image_reference']);
    assert.deepEqual(referenceIntentOptions(museModel, videoGeneration), ['source_video', 'image_reference']);
    assert.equal(resolveReferenceIntent(wanModel, imageGeneration, 'first_frame'), 'first_frame');
    assert.equal(resolveReferenceIntent(museModel, imageGeneration, 'first_frame'), 'image_reference');
  });

  it('validates video reference combinations, task requirements, and caps before submitting', () => {
    assert.equal(validateVideoReferenceCombination([]), null);
    assert.equal(validateVideoReferenceCombination(['first_frame']), null);
    assert.equal(validateVideoReferenceCombination(['first_frame', 'last_frame']), null);
    assert.equal(validateVideoReferenceCombination(['source_video', 'image_reference']), null);
    assert.match(validateVideoReferenceCombination(['last_frame']) ?? '', /First frame/);
    assert.match(validateVideoReferenceCombination(['first_frame', 'first_frame']) ?? '', /at most one/i);
    assert.match(validateVideoReferenceCombination(['first_frame', 'source_video']) ?? '', /cannot be combined/i);
    assert.match(validateVideoReferenceCombination(['first_frame', 'last_frame', 'image_reference']) ?? '', /cannot be combined/i);
    assert.match(validateVideoReferenceCombination(['image_reference'], { task: 'edit' }) ?? '', /exactly one Source video/);
    assert.equal(validateVideoReferenceCombination(['source_video', 'image_reference'], { task: 'edit', maxReferenceImages: 20, maxReferenceVideos: 5 }), null);
    assert.match(validateVideoReferenceCombination(['image_reference', 'image_reference'], { maxReferenceImages: 1, modelName: 'Test' }) ?? '', /at most 1 Image/);
  });

  it('normalizes OpenRouter Muse Video 2 (locked audio, no seed) and Wan 3.0 (toggleable audio, seed) controls', () => {
    const testCatalog: ModelCatalog = {
      provider: 'byteplus',
      updated: '2026-12-19',
      sourceDocs: [],
      models: [museModel, wanModel]
    };
    const baseCtl: GenerationControls = {
      mode: 'video',
      modelId: wanModel.id,
      prompt: 'test',
      ratio: '16:9',
      res: '1080p',
      length: 5,
      fps: 24,
      camera: false,
      audio: false,
      guidance: 7,
      seed: 42,
      params: {}
    };

    assert.equal(supportsAudio(museModel), true);
    assert.equal(supportsAudioToggle(museModel), false);
    assert.equal(supportsSeed(museModel), false);
    assert.equal(supportsAudioToggle(wanModel), true);
    assert.equal(supportsSeed(wanModel), true);

    const switchedToMuse = normalizeControls(testCatalog, baseCtl, { modelId: museModel.id, audio: false });
    assert.equal(switchedToMuse.audio, true);
    assert.equal(switchedToMuse.seed, '');
    assert.equal(switchedToMuse.res, '720p');
    assert.equal(switchedToMuse.params.task, 'generate');

    const switchedToWan = normalizeControls(testCatalog, switchedToMuse, { modelId: wanModel.id });
    assert.equal(switchedToWan.audio, true);
    const wanSilent = normalizeControls(testCatalog, switchedToWan, { audio: false, seed: 99 });
    assert.equal(wanSilent.audio, false);
    assert.equal(wanSilent.seed, 99);
  });
});
