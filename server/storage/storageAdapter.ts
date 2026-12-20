import type { GenerationMedia, PresignAssetRole, PresignPurpose } from '../contracts.js';

export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  signal?: AbortSignal;
}

export interface PutObjectResult extends GenerationMedia {}

export interface PresignGetInput {
  key: string;
  purpose: PresignPurpose;
  filename?: string;
  contentType?: string;
  ttlSeconds?: number;
  assetRole?: PresignAssetRole;
}

export interface PresignGetResult {
  url: string;
  expiresAt: string;
  contentType?: string;
  filename?: string;
}

export interface GetObjectInput {
  key: string;
  contentType?: string;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface GetObjectResult {
  body: Buffer;
  contentType: string;
  size: number;
}

export interface HeadObjectInput {
  key: string;
  signal?: AbortSignal;
}

export interface HeadObjectResult {
  size: number;
  contentType?: string;
}

export interface ObjectStorageAdapter {
  putObject(input: PutObjectInput): Promise<PutObjectResult>;
  presignGet(input: PresignGetInput): Promise<PresignGetResult>;
  getObject(input: GetObjectInput): Promise<GetObjectResult>;
  headObject?(input: HeadObjectInput): Promise<HeadObjectResult>;
  deleteObject?(key: string): Promise<void>;
}
