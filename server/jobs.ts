import fs from 'node:fs';
import path from 'node:path';
import type {
  GenerateStatusResponse,
  GenerationJobStatus,
  GenerationMedia,
  GenerationProviderTask,
  GenerationUsage,
  JobRecoveryHint,
  PostGenerationStage,
  StoredMediaAsset
} from './contracts.js';
import type { CompletedImageTask } from './provider/imageAdapter.js';
import { mergeProviderUsage } from './provider/usage.js';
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

export interface PersistedResumableVideoTask {
  providerTask: GenerationProviderTask;
  videoUrl?: string;
  waitForFileId?: string;
  thumbnailUrl?: string;
  extractThumbnailFromVideo?: boolean;
  durationSeconds?: number;
  usage?: GenerationUsage;
}

export interface JobRecord {
  id: string;
  modality?: 'image' | 'video';
  modelId?: string;
  generationId?: string;
  keyPrefix?: string;
  status: GenerationJobStatus;
  progress?: { label: string; percent?: number };
  error?: string;
  retryable?: boolean;
  failedStage?: PostGenerationStage;
  recovery?: JobRecoveryHint;
  providerTask?: GenerationProviderTask;
  usage?: GenerationUsage;
  result?: { media: GenerationMedia; usage?: GenerationUsage };
  /** Server-internal post-generation checkpoint; never serialized to API responses. */
  checkpoint?: JobCheckpoint;
  /** Disk-persisted non-buffer task metadata for resuming after server restart. */
  resumableTask?: PersistedResumableVideoTask;
  createdAt: string;
  updatedAt: string;
  cancelled?: boolean;
}

interface PersistedJobFile {
  version: 1;
  jobs: Array<Omit<JobRecord, 'checkpoint'>>;
}

export interface JobStoreOptions {
  persistPath?: string | null;
  terminalRetentionMs?: number;
  retryableRetentionMs?: number;
  logger?: Pick<Console, 'warn'>;
}

const DEFAULT_BUFFER_TTL_MS = 60 * 60_000;
const DEFAULT_TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const DEFAULT_RETRYABLE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export class JobStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly listeners = new Map<string, Set<JobListener>>();
  private readonly persistPath: string | null;
  private readonly terminalRetentionMs: number;
  private readonly retryableRetentionMs: number;
  private readonly logger: Pick<Console, 'warn'>;

  constructor(options: JobStoreOptions = {}) {
    this.persistPath = options.persistPath ?? null;
    this.terminalRetentionMs = options.terminalRetentionMs ?? DEFAULT_TERMINAL_RETENTION_MS;
    this.retryableRetentionMs = options.retryableRetentionMs ?? DEFAULT_RETRYABLE_RETENTION_MS;
    this.logger = options.logger ?? console;
    if (this.persistPath) this.loadFromDisk();
  }

  create(initial: Partial<Omit<JobRecord, 'id' | 'createdAt' | 'updatedAt'>> = {}): JobRecord {
    this.pruneExpiredCheckpointBuffers();
    const now = new Date().toISOString();
    const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const job: JobRecord = {
      ...initial,
      id,
      status: initial.status ?? 'queued',
      progress: initial.progress ?? { label: 'Queued' },
      createdAt: now,
      updatedAt: now
    };
    this.jobs.set(id, job);
    this.saveToDisk();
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
    this.saveToDisk();
    this.notify(id);
    return job;
  }

  get(id: string): JobRecord | undefined { return this.jobs.get(id); }

  list(): JobRecord[] { return [...this.jobs.values()]; }

  cancel(id: string, usage?: GenerationUsage): JobRecord {
    const existing = this.jobs.get(id);
    if (!existing) {
      const now = new Date().toISOString();
      const job: JobRecord = {
        id,
        status: 'cancelled',
        progress: { label: 'Cancelled' },
        ...(usage ? { usage } : {}),
        createdAt: now,
        updatedAt: now,
        cancelled: true
      };
      this.jobs.set(id, job);
      this.saveToDisk();
      return job;
    }
    if (existing.status !== 'complete' && existing.status !== 'failed') {
      const preservedProviderTask = existing.providerTask
        ?? existing.recovery?.providerTask
        ?? (existing.checkpoint?.modality === 'video' ? existing.checkpoint.completedTask.providerTask : undefined);
      const preservedUsage = mergeProviderUsage(usage, existing.usage ?? existing.checkpoint?.usage);
      if (existing.status === 'cancelled') {
        if (preservedUsage && JSON.stringify(preservedUsage) !== JSON.stringify(existing.usage)) {
          this.patch(id, { usage: preservedUsage });
        }
        return this.jobs.get(id)!;
      }
      this.patch(id, {
        status: 'cancelled',
        cancelled: true,
        progress: { label: 'Cancelled' },
        retryable: undefined,
        failedStage: undefined,
        recovery: undefined,
        checkpoint: undefined,
        resumableTask: undefined,
        ...(preservedProviderTask ? { providerTask: preservedProviderTask } : {}),
        ...(preservedUsage ? { usage: preservedUsage } : {})
      });
    }
    return this.jobs.get(id)!;
  }

  patch(id: string, patch: Partial<Omit<JobRecord, 'id' | 'createdAt'>>): JobRecord {
    const existing = this.jobs.get(id);
    if (!existing) throw new Error(`Unknown job ${id}`);
    const job: JobRecord = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    if (patch.checkpoint !== undefined) {
      job.resumableTask = extractResumableTask(patch.checkpoint);
    }
    this.jobs.set(id, job);
    this.saveToDisk();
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
    if (job.providerTask !== undefined) payload.providerTask = job.providerTask;
    if (job.usage !== undefined) payload.usage = job.usage;
    return payload;
  }

  pruneExpiredCheckpointBuffers(maxAgeMs = DEFAULT_BUFFER_TTL_MS, now = Date.now()): void {
    for (const job of this.jobs.values()) {
      if (job.status !== 'failed' || !job.checkpoint) continue;
      const updatedMs = Date.parse(job.updatedAt);
      if (!Number.isFinite(updatedMs) || now - updatedMs < maxAgeMs) continue;
      if (job.checkpoint.modality === 'video') {
        if (job.checkpoint.completedTask.videoSource.kind === 'url') {
          job.checkpoint.videoBytes = undefined;
          if (job.checkpoint.completedTask.thumbnailSource.kind === 'url') {
            job.checkpoint.thumbnailBytes = undefined;
          }
        }
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedJobFile>;
      if (!Array.isArray(parsed.jobs)) return;
      const now = Date.now();
      for (const entry of parsed.jobs) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.status !== 'string') continue;
        if (this.isExpiredForDisk(entry, now)) continue;
        this.jobs.set(entry.id, { ...entry });
      }
    } catch (error) {
      this.logger.warn(`[jobs] failed to load persisted jobs from ${this.persistPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    const now = Date.now();
    const persisted: Array<Omit<JobRecord, 'checkpoint'>> = [];
    for (const job of this.jobs.values()) {
      if (this.isExpiredForDisk(job, now)) continue;
      const { checkpoint, ...rest } = job;
      const resumableTask = rest.resumableTask ?? extractResumableTask(checkpoint);
      const recovery = rest.recovery ?? extractRecoveryFromCheckpoint(checkpoint);
      persisted.push({
        ...rest,
        ...(resumableTask ? { resumableTask } : {}),
        ...(recovery ? { recovery } : {})
      });
    }
    const payload: PersistedJobFile = { version: 1, jobs: persisted };
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const tmpPath = `${this.persistPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
    } catch (error) {
      this.logger.warn(`[jobs] failed to persist jobs to ${this.persistPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private isExpiredForDisk(job: Pick<JobRecord, 'status' | 'retryable' | 'updatedAt' | 'cancelled'>, now: number): boolean {
    const updatedMs = Date.parse(job.updatedAt);
    if (!Number.isFinite(updatedMs)) return false;
    const age = now - updatedMs;
    if (job.status === 'failed' && job.retryable) return age > this.retryableRetentionMs;
    if (job.status === 'complete' || job.status === 'failed' || job.status === 'cancelled' || job.cancelled) return age > this.terminalRetentionMs;
    return false;
  }

  private notify(id: string): void {
    const listeners = this.listeners.get(id);
    if (!listeners) return;
    for (const listener of [...listeners]) listener();
  }
}

function extractResumableTask(checkpoint: JobCheckpoint | undefined): PersistedResumableVideoTask | undefined {
  if (!checkpoint || checkpoint.modality !== 'video') return undefined;
  const task = checkpoint.completedTask;
  const videoUrl = task.videoSource.kind === 'url' ? task.videoSource.url : undefined;
  const waitForFileId = task.videoSource.kind === 'url' ? task.videoSource.waitForFileId : undefined;
  const thumbnailUrl = task.thumbnailSource.kind === 'url' ? task.thumbnailSource.url : undefined;
  const extractThumbnailFromVideo = task.thumbnailSource.kind === 'extract_from_video';
  if (!videoUrl && !checkpoint.uploadedVideo) return undefined;
  return {
    providerTask: task.providerTask,
    videoUrl,
    waitForFileId,
    thumbnailUrl,
    extractThumbnailFromVideo,
    durationSeconds: checkpoint.durationSeconds ?? task.durationSeconds,
    usage: checkpoint.usage ?? task.usage
  };
}

function extractRecoveryFromCheckpoint(checkpoint: JobCheckpoint | undefined): JobRecoveryHint | undefined {
  if (!checkpoint || checkpoint.modality !== 'video') return undefined;
  return {
    modelId: checkpoint.modelId,
    generationId: checkpoint.generationId,
    providerTask: checkpoint.completedTask.providerTask,
    uploadedVideo: checkpoint.uploadedVideo,
    uploadedThumbnail: checkpoint.uploadedThumbnail
  };
}
