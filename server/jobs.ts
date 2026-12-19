import type {
  GenerateStatusResponse,
  GenerationJobStatus,
  GenerationMedia,
  GenerationUsage,
  JobRecoveryHint,
  PostGenerationStage,
  StoredMediaAsset
} from './contracts.js';
import type { CompletedImageTask } from './provider/imageAdapter.js';
import type { CompletedVideoTask } from './provider/videoAdapter.js';

type JobListener = () => void;

export interface VideoJobCheckpoint {
  modality: 'video';
  modelId: string;
  generationId: string;
  keyPrefix: string;
  videoKey: string;
  thumbnailKey?: string;
  completedTask: CompletedVideoTask;
  videoBytes?: Buffer;
  videoContentType?: 'video/mp4';
  durationSeconds?: number;
  thumbnailBytes?: Buffer;
  thumbnailContentType?: 'image/jpeg' | 'image/png' | 'image/webp';
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  uploadedVideo?: StoredMediaAsset;
  uploadedThumbnail?: StoredMediaAsset;
  usage?: GenerationUsage;
}

export interface ImageJobCheckpoint {
  modality: 'image';
  modelId: string;
  generationId: string;
  keyPrefix: string;
  imageKey?: string;
  completedTask: CompletedImageTask;
  imageBytes?: Buffer;
  contentType?: string;
  uploadedImage?: StoredMediaAsset;
  usage?: GenerationUsage;
}

export type JobCheckpoint = VideoJobCheckpoint | ImageJobCheckpoint;

export interface JobRecord {
  id: string;
  status: GenerationJobStatus;
  progress?: { label: string; percent?: number };
  error?: string;
  retryable?: boolean;
  failedStage?: PostGenerationStage;
  recovery?: JobRecoveryHint;
  result?: { media: GenerationMedia; usage?: GenerationUsage };
  /** Server-internal post-generation checkpoint; never serialized to API responses. */
  checkpoint?: JobCheckpoint;
  createdAt: string;
  updatedAt: string;
  cancelled?: boolean;
}

const DEFAULT_BUFFER_TTL_MS = 60 * 60_000;

export class JobStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly listeners = new Map<string, Set<JobListener>>();

  create(): JobRecord {
    this.pruneExpiredCheckpointBuffers();
    const now = new Date().toISOString();
    const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const job: JobRecord = { id, status: 'queued', progress: { label: 'Queued' }, createdAt: now, updatedAt: now };
    this.jobs.set(id, job);
    return job;
  }

  createWithId(id: string, initial: Partial<Omit<JobRecord, 'id' | 'createdAt'>> = {}): JobRecord {
    this.pruneExpiredCheckpointBuffers();
    const now = new Date().toISOString();
    const job: JobRecord = {
      ...initial,
      id,
      status: initial.status ?? 'uploading',
      progress: initial.progress ?? { label: 'Retrying' },
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(id, job);
    this.notify(id);
    return job;
  }

  get(id: string): JobRecord | undefined { return this.jobs.get(id); }

  cancel(id: string): JobRecord {
    const existing = this.jobs.get(id);
    if (!existing) {
      const now = new Date().toISOString();
      const job: JobRecord = { id, status: 'cancelled', progress: { label: 'Cancelled' }, createdAt: now, updatedAt: now, cancelled: true };
      this.jobs.set(id, job);
      return job;
    }
    if (existing.status !== 'complete' && existing.status !== 'failed') {
      this.patch(id, {
        status: 'cancelled',
        cancelled: true,
        progress: { label: 'Cancelled' },
        retryable: undefined,
        failedStage: undefined,
        recovery: undefined,
        checkpoint: undefined
      });
    }
    return this.jobs.get(id)!;
  }

  patch(id: string, patch: Partial<Omit<JobRecord, 'id' | 'createdAt'>>): JobRecord {
    const existing = this.jobs.get(id);
    if (!existing) throw new Error(`Unknown job ${id}`);
    const job = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.jobs.set(id, job);
    this.notify(id);
    return job;
  }

  subscribe(id: string, listener: JobListener): () => void {
    let listeners = this.listeners.get(id);
    if (!listeners) {
      listeners = new Set<JobListener>();
      this.listeners.set(id, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(id);
    };
  }

  response(id: string): GenerateStatusResponse | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    const payload: GenerateStatusResponse = {
      ok: true,
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      error: job.error,
      result: job.result,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt
    };
    if (job.retryable !== undefined) payload.retryable = job.retryable;
    if (job.failedStage !== undefined) payload.failedStage = job.failedStage;
    if (job.recovery !== undefined) payload.recovery = job.recovery;
    return payload;
  }

  pruneExpiredCheckpointBuffers(maxAgeMs = DEFAULT_BUFFER_TTL_MS, now = Date.now()): void {
    for (const job of this.jobs.values()) {
      if (job.status !== 'failed' || !job.checkpoint) continue;
      const updatedMs = Date.parse(job.updatedAt);
      if (!Number.isFinite(updatedMs) || now - updatedMs < maxAgeMs) continue;
      if (job.checkpoint.modality === 'video') {
        // Release raw media buffers on stale un-retried jobs; BytePlus/Veo can still re-download via providerTask.
        if (job.checkpoint.completedTask.videoSource.kind === 'url') {
          job.checkpoint.videoBytes = undefined;
          if (job.checkpoint.completedTask.thumbnailSource.kind === 'url') {
            job.checkpoint.thumbnailBytes = undefined;
          }
        }
      }
    }
  }

  private notify(id: string): void {
    const listeners = this.listeners.get(id);
    if (!listeners) return;
    for (const listener of [...listeners]) listener();
  }
}
