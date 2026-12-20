import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';

// ffmpeg-static ships a CommonJS module whose export is the binary path string; under
// NodeNext the default import is typed as the module namespace, so normalize it here.
export const defaultFfmpegPath = ffmpegStatic as unknown as string | null;

const MAX_STDERR_BYTES = 256 * 1024;
const KILL_CLOSE_GRACE_MS = 2_000;

export interface RunFfmpegOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  allowNonZeroExit?: boolean;
  captureStdout?: boolean;
  maxStdoutBytes?: number;
  label?: string;
}

export interface RunFfmpegResult {
  stdout: Buffer;
  stderr: string;
  code: number | null;
}

export async function withTempDir<T>(prefix: string, operation: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await operation(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function runFfmpeg(
  binary: string,
  args: string[],
  options: RunFfmpegOptions
): Promise<RunFfmpegResult> {
  const label = options.label ?? 'Media processing';
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`${label} cancelled.`));
      return;
    }

    const captureStdout = Boolean(options.captureStdout);
    const maxStdoutBytes = options.maxStdoutBytes;
    const child = spawn(binary, args, {
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe']
    });
    const outChunks: Buffer[] = [];
    let outBytes = 0;
    const errChunks: Buffer[] = [];
    let errBytes = 0;
    let settled = false;
    let terminationError: Error | null = null;
    let closeGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const killAndReject = (error: Error) => {
      if (terminationError) return;
      terminationError = error;
      clearTimeout(timer);
      child.kill('SIGKILL');
      // Wait briefly for child 'close' so callers cleaning temp dirs don't race a dying process.
      closeGraceTimer = setTimeout(() => {
        finish(() => reject(error));
      }, KILL_CLOSE_GRACE_MS);
    };

    const onAbort = () => killAndReject(new Error(`${label} cancelled.`));
    const timer = setTimeout(() => killAndReject(new Error(`${label} timed out.`)), options.timeoutMs);

    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (captureStdout && child.stdout) {
      child.stdout.on('data', (chunk: Buffer) => {
        if (terminationError) return;
        if (maxStdoutBytes !== undefined && outBytes + chunk.length > maxStdoutBytes) {
          killAndReject(new Error(`${label} exceeded output size limit.`));
          return;
        }
        outChunks.push(chunk);
        outBytes += chunk.length;
      });
    }
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - errBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(slice);
      errBytes += slice.length;
    });
    child.on('error', (error) => {
      finish(() => reject(new Error(`${label} failed to start: ${error instanceof Error ? error.message : String(error)}`)));
    });
    child.on('close', (code) => {
      if (terminationError) {
        const err = terminationError;
        finish(() => reject(err));
        return;
      }
      const stderr = Buffer.concat(errChunks, errBytes).toString('utf8');
      if (code !== 0 && !options.allowNonZeroExit) {
        const detail = stderr.slice(0, 300).trim();
        finish(() => reject(new Error(`${label} failed (exit ${code ?? 'null'})${detail ? `: ${detail}` : ''}.`)));
        return;
      }
      finish(() => resolve({ stdout: captureStdout ? Buffer.concat(outChunks, outBytes) : Buffer.alloc(0), stderr, code }));
    });
  });
}
