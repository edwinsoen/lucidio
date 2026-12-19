import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Generation, ModelCatalogEntry } from '../types';
import { referenceIntentOptions, validateVideoReferenceCombination } from './referenceIntents';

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

describe('referenceIntents', () => {
  it('offers first_frame for completed video generations that have a thumbnail image', () => {
    assert.deepEqual(referenceIntentOptions(seedanceModel, videoGeneration), [
      'source_video',
      'first_frame',
      'last_frame',
      'image_reference'
    ]);
  });

  it('validates video reference combinations before submitting', () => {
    assert.equal(validateVideoReferenceCombination([]), null);
    assert.equal(validateVideoReferenceCombination(['first_frame']), null);
    assert.equal(validateVideoReferenceCombination(['first_frame', 'last_frame']), null);
    assert.equal(validateVideoReferenceCombination(['source_video', 'image_reference']), null);
    assert.match(validateVideoReferenceCombination(['last_frame']) ?? '', /First frame/);
    assert.match(validateVideoReferenceCombination(['first_frame', 'first_frame']) ?? '', /at most one/i);
    assert.match(validateVideoReferenceCombination(['first_frame', 'source_video']) ?? '', /cannot be combined/i);
    assert.match(validateVideoReferenceCombination(['first_frame', 'last_frame', 'image_reference']) ?? '', /cannot be combined/i);
  });
});
