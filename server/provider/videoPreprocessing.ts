import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { VideoExtensionSourceMode } from '../contracts.js';
import type { VideoExtensionInputSpec } from '../modelCatalog.js';
import { defaultFfmpegPath, runFfmpeg, withTempDir } from './ffmpeg.js';
import { VideoProviderError } from './videoAdapter.js';

const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 30_000;
const DURATION_GRACE_SECONDS = 0.02;
const FRAMECRC_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
export const WAV_HEADER_BYTES = 44;

/**
 * Typed error raised when user-provided media fails format/codec/stream validation
 * (distinct from ffmpeg spawn/timeout/binary server faults).
 */
export class InvalidMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMediaError';
  }
}

export interface MediaProbeResult {
  durationSeconds: number;
  containerFormats: string[];
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  pixFmt?: string;
  width?: number;
  height?: number;
  sar?: string;
  fps?: number;
  tbr?: number;
  rotationDegrees?: number;
  audioCodec?: string;
}

export interface PrepareExtensionSourceVideoInput {
  bytes: Buffer;
  sourceMode: VideoExtensionSourceMode;
  targetRatio: string;
  spec?: VideoExtensionInputSpec;
  modelName: string;
  sourceAudio?: 'none' | 'optional' | 'required';
  maxAudioBytes?: number;
  signal?: AbortSignal;
}

export interface PreparedExtensionSourceVideo {
  normalized: boolean;
  bytes?: Buffer;
  contentType: 'video/mp4';
  sourceAudio?: ExtractedAudioWav;
}

export interface ExtractVideoAudioInput {
  bytes: Buffer;
  maxAudioBytes?: number;
  signal?: AbortSignal;
}

export interface ExtractedAudioWav {
  bytes: Buffer;
  contentType: 'audio/wav';
}

export interface ValidatedAudioUpload {
  durationSeconds: number;
}

export interface VideoPreprocessor {
  validateUploadedAudio(bytes: Buffer, contentType: 'audio/wav' | 'audio/mpeg', signal?: AbortSignal): Promise<ValidatedAudioUpload>;
  prepareExtensionSourceVideo(input: PrepareExtensionSourceVideoInput): Promise<PreparedExtensionSourceVideo>;
  extractVideoAudioWav(input: ExtractVideoAudioInput): Promise<ExtractedAudioWav>;
}

export interface VideoPreprocessorOptions {
  ffmpegPath?: string | null;
  timeoutMs?: number;
}

/**
 * Parses `ffmpeg -hide_banner -i <file>` stderr output into structured media metadata.
 * Avoids requiring a separate system `ffprobe` binary (only `ffmpeg-static` is bundled).
 */
export function parseFfmpegProbeOutput(stderr: string): MediaProbeResult {
  const inputFormatMatch = stderr.match(/Input #0,\s*([^,\n]+(?:,[^,\n]+)*?),\s*from\s+/);
  const containerFormats = inputFormatMatch
    ? inputFormatMatch[1].split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
    : [];

  const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSeconds = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : 0;

  let hasVideo = false;
  let videoCodec: string | undefined;
  let pixFmt: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let sar: string | undefined;
  let fps: number | undefined;
  let tbr: number | undefined;
  let hasAudio = false;
  let audioCodec: string | undefined;

  let inPrimaryVideoStream = false;
  let videoDisplayMatrixRotation: number | undefined;
  let videoRotateTag: number | undefined;

  for (const line of stderr.split(/\r?\n/)) {
    if (/^\s*Stream #/.test(line)) {
      inPrimaryVideoStream = false;

      const videoMatch = line.match(/Stream #\d+:\d+[^:\n]*:\s*Video:\s*([a-zA-Z0-9_]+)/);
      if (videoMatch && !/\(attached pic\)/i.test(line)) {
        if (!hasVideo) {
          hasVideo = true;
          inPrimaryVideoStream = true;
          videoCodec = videoMatch[1].toLowerCase();
          const videoDetail = line.slice(line.indexOf('Video:') + 'Video:'.length);
          const fields = splitTopLevelComma(videoDetail);
          if (fields[1]) {
            const pixMatch = fields[1].trim().match(/^([a-z0-9_]+)/i);
            if (pixMatch) pixFmt = pixMatch[1].toLowerCase();
          }
          const dimMatch = videoDetail.match(/,\s*(\d{2,5})x(\d{2,5})(?:\s|\[|,|$)/);
          if (dimMatch) {
            width = Number(dimMatch[1]);
            height = Number(dimMatch[2]);
          }
          const sarMatch = videoDetail.match(/\bSAR\s+(\d+:\d+)\b/i);
          if (sarMatch) {
            sar = sarMatch[1];
          }
          const fpsMatch = videoDetail.match(/,\s*(\d+(?:\.\d+)?)(k)?\s*fps\b/i);
          const tbrMatch = videoDetail.match(/,\s*(\d+(?:\.\d+)?)(k)?\s*tbr\b/i);
          if (fpsMatch) fps = Number(fpsMatch[1]) * (fpsMatch[2] ? 1000 : 1);
          if (tbrMatch) tbr = Number(tbrMatch[1]) * (tbrMatch[2] ? 1000 : 1);
          if (fps === undefined && tbr !== undefined) fps = tbr;
        }
        continue;
      }

      const audioMatch = line.match(/Stream #\d+:\d+[^:\n]*:\s*Audio:\s*([a-zA-Z0-9_]+)/);
      if (audioMatch && !hasAudio) {
        hasAudio = true;
        audioCodec = audioMatch[1].toLowerCase();
      }
      continue;
    }

    if (/^(?:Output #|At least one output|Input #)/.test(line)) {
      inPrimaryVideoStream = false;
      continue;
    }

    if (inPrimaryVideoStream) {
      const displayMatrixMatch = line.match(/displaymatrix:\s*rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i);
      if (displayMatrixMatch) {
        videoDisplayMatrixRotation = Number(displayMatrixMatch[1]);
      }
      const rotateTagMatch = line.match(/^\s*rotate\s*:\s*(-?\d+(?:\.\d+)?)\s*$/i);
      if (rotateTagMatch) {
        videoRotateTag = Number(rotateTagMatch[1]);
      }
    }
  }

  let rotationDegrees: number | undefined;
  if (hasVideo) {
    rotationDegrees = 0;
    const rawRotation = videoDisplayMatrixRotation ?? videoRotateTag ?? 0;
    if (Number.isFinite(rawRotation)) {
      const normalized = ((rawRotation % 360) + 360) % 360;
      rotationDegrees = normalized === 360 ? 0 : normalized;
    }
  }

  return {
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    containerFormats,
    hasVideo,
    hasAudio,
    videoCodec,
    pixFmt,
    width,
    height,
    sar,
    fps,
    tbr,
    rotationDegrees,
    audioCodec
  };
}

export interface FramecrcVideoBounds {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
}

/**
 * Parses `ffmpeg -map 0:V:0 -c copy -f framecrc -` stdout to compute container-relative
 * primary video stream bounds `[startSeconds, endSeconds]` and exact duration
 * (handling B-frame reordering, delayed video start PTS, and trailing audio streams).
 */
export function parseFramecrcVideoBounds(stdout: string): FramecrcVideoBounds | null {
  const tbMatch = stdout.match(/^#tb\s+0:\s*(\d+)\/(\d+)/m);
  if (!tbMatch) return null;
  const tbNum = Number(tbMatch[1]);
  const tbDen = Number(tbMatch[2]);
  if (!Number.isFinite(tbNum) || !Number.isFinite(tbDen) || tbNum <= 0 || tbDen <= 0) return null;

  const parseNumericCol = (col: string): number => {
    const trimmed = col.trim();
    return trimmed === '' ? Number.NaN : Number(trimmed);
  };

  let minPts: number | null = null;
  let maxEnd: number | null = null;
  let lastPositiveDur = 0;
  let frameCount = 0;
  let discardedPackets = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(',');
    if (cols.length < 4) continue;
    // Skip edit-list discarded packets (AV_PKT_FLAG_DISCARD = 0x4) so bounds reflect playable video.
    const flagMatch = line.match(/,\s*F=0x([0-9a-f]+)/i);
    if (flagMatch && (Number.parseInt(flagMatch[1], 16) & 0x4) !== 0) {
      discardedPackets += 1;
      continue;
    }
    const dts = parseNumericCol(cols[1]);
    const ptsRaw = parseNumericCol(cols[2]);
    const pts = Number.isFinite(ptsRaw) ? ptsRaw : dts;
    const durRaw = parseNumericCol(cols[3]);
    if (!Number.isFinite(pts)) continue;
    const dur = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : lastPositiveDur;
    if (Number.isFinite(durRaw) && durRaw > 0) lastPositiveDur = durRaw;
    if (minPts === null || pts < minPts) minPts = pts;
    const end = pts + Math.max(0, dur);
    if (maxEnd === null || end > maxEnd) maxEnd = end;
    frameCount += 1;
  }

  if (frameCount === 0 || minPts === null || maxEnd === null) {
    return discardedPackets > 0 ? { startSeconds: 0, endSeconds: 0, durationSeconds: 0 } : null;
  }
  if (lastPositiveDur === 0 && frameCount > 1 && maxEnd > minPts) {
    maxEnd += (maxEnd - minPts) / (frameCount - 1);
  }
  if (maxEnd <= minPts) return null;
  const scale = tbNum / tbDen;
  const startSeconds = minPts * scale;
  const endSeconds = maxEnd * scale;
  return { startSeconds, endSeconds, durationSeconds: endSeconds - startSeconds };
}

export function hasValidAudioMagicBytes(bytes: Buffer, contentType: 'audio/wav' | 'audio/mpeg'): boolean {
  if (contentType === 'audio/wav') {
    return bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WAVE';
  }
  if (bytes.length < 4) return false;
  if (bytes.subarray(0, 3).toString('ascii') === 'ID3') return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

async function probePathWithBinary(ffmpeg: string, inputPath: string, signal?: AbortSignal): Promise<MediaProbeResult> {
  const result = await runFfmpeg(ffmpeg, ['-nostdin', '-hide_banner', '-i', inputPath], {
    timeoutMs: PROBE_TIMEOUT_MS,
    signal,
    allowNonZeroExit: true,
    label: 'Media probe'
  });
  return parseFfmpegProbeOutput(result.stderr);
}

export async function probeMedia(
  bytes: Buffer,
  extHint: string,
  options: { ffmpegPath?: string | null; signal?: AbortSignal } = {}
): Promise<MediaProbeResult> {
  const ffmpeg = options.ffmpegPath !== undefined ? options.ffmpegPath : defaultFfmpegPath;
  if (!ffmpeg) throw new Error('ffmpeg-static binary path is unavailable.');
  const safeExt = extHint.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  return withTempDir('lucidio-probe-', async (dir) => {
    const inputPath = path.join(dir, `${randomBytes(8).toString('hex')}.${safeExt}`);
    await fs.writeFile(inputPath, bytes);
    return probePathWithBinary(ffmpeg, inputPath, options.signal);
  });
}

export function createVideoPreprocessor(options: VideoPreprocessorOptions = {}): VideoPreprocessor {
  const binary = options.ffmpegPath !== undefined ? options.ffmpegPath : defaultFfmpegPath;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;

  function requireFfmpeg(): string {
    if (!binary) throw new Error('ffmpeg-static binary path is unavailable.');
    return binary;
  }

  async function probePath(inputPath: string, signal?: AbortSignal): Promise<MediaProbeResult> {
    return probePathWithBinary(requireFfmpeg(), inputPath, signal);
  }

  async function probeVideoStreamBounds(inputPath: string, signal?: AbortSignal): Promise<FramecrcVideoBounds | null> {
    const ffmpeg = requireFfmpeg();
    try {
      const result = await runFfmpeg(
        ffmpeg,
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', inputPath, '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'],
        {
          timeoutMs: PROBE_TIMEOUT_MS,
          signal,
          captureStdout: true,
          maxStdoutBytes: FRAMECRC_MAX_STDOUT_BYTES,
          allowNonZeroExit: true,
          label: 'Video stream duration probe'
        }
      );
      if (result.code !== 0) return null;
      return parseFramecrcVideoBounds(result.stdout.toString('utf8'));
    } catch (error) {
      if (!signal?.aborted && error instanceof Error && /exceeded output size limit/i.test(error.message)) {
        return null;
      }
      throw error;
    }
  }

  async function validateUploadedAudio(
    bytes: Buffer,
    contentType: 'audio/wav' | 'audio/mpeg',
    signal?: AbortSignal
  ): Promise<ValidatedAudioUpload> {
    if (!hasValidAudioMagicBytes(bytes, contentType)) {
      throw new InvalidMediaError(`Audio bytes do not match declared ${contentType} format.`);
    }
    const ext = contentType === 'audio/wav' ? 'wav' : 'mp3';
    const probe = await probeMedia(bytes, ext, { ffmpegPath: requireFfmpeg(), signal });
    if (!probe.hasAudio || probe.hasVideo || probe.durationSeconds <= 0) {
      throw new InvalidMediaError('Uploaded file must contain a valid audio track with positive duration.');
    }
    if (contentType === 'audio/mpeg' && (probe.audioCodec !== 'mp3' || !probe.containerFormats.includes('mp3'))) {
      throw new InvalidMediaError('Audio bytes do not match declared audio/mpeg (MP3) format.');
    }
    if (contentType === 'audio/wav' && (!probe.containerFormats.includes('wav') || !probe.audioCodec || !/^(?:pcm_|adpcm_)/i.test(probe.audioCodec))) {
      throw new InvalidMediaError('Audio bytes do not match declared audio/wav (WAV) format.');
    }
    return { durationSeconds: probe.durationSeconds };
  }

  function assertAudioBudgetNonEmpty(maxAudioBytes?: number): void {
    if (maxAudioBytes !== undefined && maxAudioBytes <= WAV_HEADER_BYTES) {
      throw new VideoProviderError('Total audio reference size exceeds the 128 MiB limit.');
    }
  }

  async function extractAudioWavToFile(
    ffmpeg: string,
    inputPath: string,
    outputPath: string,
    maxAudioBytes?: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    assertAudioBudgetNonEmpty(maxAudioBytes);
    const args = [
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-i',
      inputPath,
      '-map',
      '0:a:0',
      '-vn',
      '-map_metadata',
      '-1',
      '-fflags',
      '+bitexact',
      '-acodec',
      'pcm_s16le',
      '-ar',
      '44100',
      '-ac',
      '2'
    ];
    if (maxAudioBytes !== undefined) {
      args.push('-fs', String(Math.max(4096, maxAudioBytes + 65_536)));
    }
    args.push(outputPath);
    await runFfmpeg(ffmpeg, args, { timeoutMs, signal, label: 'Audio extraction' });
    const stat = await fs.stat(outputPath);
    if (stat.size <= WAV_HEADER_BYTES) return false;
    if (maxAudioBytes !== undefined && stat.size > maxAudioBytes) {
      throw new VideoProviderError('Total audio reference size exceeds the 128 MiB limit.');
    }
    return true;
  }

  async function prepareExtensionSourceVideo(input: PrepareExtensionSourceVideoInput): Promise<PreparedExtensionSourceVideo> {
    const ffmpeg = requireFfmpeg();
    return withTempDir('lucidio-ext-', async (dir) => {
      const token = randomBytes(8).toString('hex');
      const inputPath = path.join(dir, `${token}-in.mp4`);
      const outputPath = path.join(dir, `${token}-out.mp4`);
      const audioOutputPath = path.join(dir, `${token}-audio.wav`);
      await fs.writeFile(inputPath, input.bytes);

      const probe = await probePath(inputPath, input.signal);
      if (!probe.hasVideo || probe.durationSeconds <= 0) {
        throw new VideoProviderError('Source video could not be decoded as a valid MP4 video.');
      }

      const sourceAudioMode = input.sourceAudio ?? 'none';
      if (sourceAudioMode === 'required' && !probe.hasAudio) {
        throw new VideoProviderError('Source video has no audio track, so @Audio1 could not be attached. Turn off "Source audio (@Audio1)" to use your other audio references.');
      }
      if (sourceAudioMode !== 'none' && probe.hasAudio) {
        assertAudioBudgetNonEmpty(input.maxAudioBytes);
      }

      const videoBounds = await probeVideoStreamBounds(inputPath, input.signal);
      const videoStart = videoBounds?.startSeconds ?? 0;
      const videoEnd = videoBounds?.endSeconds ?? probe.durationSeconds;
      const videoDuration = videoBounds?.durationSeconds ?? probe.durationSeconds;

      const minSeconds = input.spec?.minSeconds;
      if (minSeconds !== undefined && videoDuration < minSeconds - DURATION_GRACE_SECONDS) {
        throw new VideoProviderError(
          `Source video is ${videoDuration.toFixed(2)}s; ${input.modelName} requires at least ${minSeconds}s for video extension.`
        );
      }

      const tailSeconds = input.spec?.defaultTailSeconds ?? 5;
      const maxSeconds = input.spec?.maxSeconds;
      const maxObservedDuration = Math.max(probe.durationSeconds, videoDuration);
      if (input.sourceMode === 'full_video' && maxSeconds !== undefined && maxObservedDuration > maxSeconds + DURATION_GRACE_SECONDS) {
        throw new VideoProviderError(
          `Source video is ${maxObservedDuration.toFixed(2)}s, exceeding ${input.modelName}'s ${maxSeconds}s limit for full-video extension. Switch to "${tailSeconds}s tail" mode instead.`
        );
      }

      // Extract & stat source audio to temp disk before heavy H.264 encode so corrupt audio or
      // borderline >128 MiB WAVs fail fast, while deferring fs.readFile until after encode succeeds.
      let hasExtractedAudioFile = false;
      if (sourceAudioMode !== 'none' && probe.hasAudio) {
        hasExtractedAudioFile = await extractAudioWavToFile(ffmpeg, inputPath, audioOutputPath, input.maxAudioBytes, input.signal);
        if (!hasExtractedAudioFile && sourceAudioMode === 'required') {
          throw new VideoProviderError('Source video audio track contained no decodable audio samples, so @Audio1 could not be attached. Turn off "Source audio (@Audio1)" to use your other audio references.');
        }
      }

      const exceedsTailVideo = input.sourceMode === 'tail_5s' && videoDuration > tailSeconds + DURATION_GRACE_SECONDS;
      const exceedsTailContainer = input.sourceMode === 'tail_5s' && probe.durationSeconds > tailSeconds + DURATION_GRACE_SECONDS;
      const trimmedStartSeconds = exceedsTailVideo
        ? Math.max(0, videoEnd - tailSeconds)
        : exceedsTailContainer
          ? Math.max(0, videoStart)
          : 0;
      const tailDurationLimit = exceedsTailVideo || exceedsTailContainer
        ? Math.max(0, videoEnd - trimmedStartSeconds)
        : undefined;

      const targetDims = parseDimensions(input.spec?.exactResolutionByRatio?.[input.targetRatio]);
      const targetFps = input.spec?.fps;
      const requiresZeroRotation = Boolean(input.spec?.zeroRotation);

      const containerOk = probe.containerFormats.some((fmt) => fmt === 'mp4' || fmt === 'mov');
      const codecOk = probe.videoCodec === 'h264';
      const audioCodecOk = !probe.hasAudio || probe.audioCodec === 'aac';
      const pixFmtOk = probe.pixFmt === 'yuv420p';
      const sarOk = !probe.sar || probe.sar === '1:1';
      const dimsMatch = !targetDims || (probe.width === targetDims.width && probe.height === targetDims.height && sarOk);
      const fpsMatch = !targetFps || (
        probe.fps !== undefined
        && Math.abs(probe.fps - targetFps) < 0.01
        && (probe.tbr === undefined || Math.abs(probe.tbr - targetFps) < 0.01)
      );
      const rotationOk = !requiresZeroRotation || !probe.rotationDegrees || Math.min(probe.rotationDegrees, 360 - probe.rotationDegrees) < 0.01;

      const readExtractedAudio = async (): Promise<ExtractedAudioWav | undefined> => {
        if (!hasExtractedAudioFile) return undefined;
        return {
          bytes: await fs.readFile(audioOutputPath),
          contentType: 'audio/wav'
        };
      };

      if (trimmedStartSeconds === 0 && tailDurationLimit === undefined && containerOk && codecOk && audioCodecOk && pixFmtOk && dimsMatch && fpsMatch && rotationOk) {
        const sourceAudio = await readExtractedAudio();
        return {
          normalized: false,
          contentType: 'video/mp4',
          ...(sourceAudio ? { sourceAudio } : {})
        };
      }

      const encode = async (startSec: number, durationCap?: number): Promise<void> => {
        const args = ['-nostdin', '-loglevel', 'error', '-y'];
        if (startSec > 0) {
          args.push('-ss', startSec.toFixed(3));
        }
        args.push('-i', inputPath, '-map', '0:V:0');
        if (probe.hasAudio) {
          args.push('-map', '0:a:0?');
        }
        if (durationCap !== undefined) {
          args.push('-t', durationCap.toFixed(3));
        }

        const vfFilters: string[] = [];
        if (targetDims) {
          if (!sarOk) {
            vfFilters.push('scale=trunc(iw*sar/2)*2:ih');
          }
          vfFilters.push(
            `scale=${targetDims.width}:${targetDims.height}:force_original_aspect_ratio=decrease`,
            `pad=${targetDims.width}:${targetDims.height}:(ow-iw)/2:(oh-ih)/2`,
            'setsar=1'
          );
        }
        if (targetFps) {
          vfFilters.push(`fps=${targetFps}`);
        }
        if (vfFilters.length) {
          args.push('-vf', vfFilters.join(','));
        }
        if (requiresZeroRotation) {
          args.push('-metadata:s:v', 'rotate=0');
        }
        args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
        if (probe.hasAudio) {
          args.push('-c:a', 'aac');
        }
        args.push('-movflags', '+faststart', outputPath);
        await runFfmpeg(ffmpeg, args, { timeoutMs, signal: input.signal, label: 'Video extension preprocessing' });
      };

      await encode(trimmedStartSeconds, tailDurationLimit);

      if ((trimmedStartSeconds > 0 || tailDurationLimit !== undefined) && minSeconds !== undefined) {
        const outVideoDuration = (await probeVideoStreamBounds(outputPath, input.signal))?.durationSeconds
          ?? (await probePath(outputPath, input.signal)).durationSeconds;
        if (outVideoDuration < minSeconds - DURATION_GRACE_SECONDS) {
          const canUseFullVideo = maxSeconds === undefined || maxObservedDuration <= maxSeconds + DURATION_GRACE_SECONDS;
          if (!exceedsTailVideo && canUseFullVideo) {
            await encode(0);
            const fallbackVideoDuration = (await probeVideoStreamBounds(outputPath, input.signal))?.durationSeconds
              ?? (await probePath(outputPath, input.signal)).durationSeconds;
            if (fallbackVideoDuration < minSeconds - DURATION_GRACE_SECONDS) {
              throw new VideoProviderError(
                `Source video stream is shorter than ${minSeconds}s after normalization; ${input.modelName} requires at least ${minSeconds}s.`
              );
            }
          } else {
            throw new VideoProviderError(
              `Trimmed ${tailSeconds}s tail segment was shorter than ${minSeconds}s; ${input.modelName} requires at least ${minSeconds}s.${exceedsTailVideo && canUseFullVideo ? ' Switch to "Full video" mode instead.' : ''}`
            );
          }
        }
      }

      const outputBytes = await fs.readFile(outputPath);
      if (outputBytes.length === 0) throw new Error('Video extension preprocessing produced an empty MP4.');
      const sourceAudio = await readExtractedAudio();
      return {
        normalized: true,
        bytes: outputBytes,
        contentType: 'video/mp4',
        ...(sourceAudio ? { sourceAudio } : {})
      };
    });
  }

  async function extractVideoAudioWav(input: ExtractVideoAudioInput): Promise<ExtractedAudioWav> {
    const ffmpeg = requireFfmpeg();
    return withTempDir('lucidio-audio-', async (dir) => {
      const token = randomBytes(8).toString('hex');
      const inputPath = path.join(dir, `${token}-in.mp4`);
      const outputPath = path.join(dir, `${token}-out.wav`);
      await fs.writeFile(inputPath, input.bytes);

      const probe = await probePath(inputPath, input.signal);
      if (!probe.hasAudio) {
        throw new VideoProviderError('Selected video reference does not contain an audio track.');
      }

      const hasSamples = await extractAudioWavToFile(ffmpeg, inputPath, outputPath, input.maxAudioBytes, input.signal);
      if (!hasSamples) {
        throw new VideoProviderError('Selected video reference does not contain decodable audio samples.');
      }
      return {
        bytes: await fs.readFile(outputPath),
        contentType: 'audio/wav'
      };
    });
  }

  return {
    validateUploadedAudio,
    prepareExtensionSourceVideo,
    extractVideoAudioWav
  };
}

export const defaultVideoPreprocessor: VideoPreprocessor = createVideoPreprocessor();

function parseDimensions(value: string | undefined): { width: number; height: number } | null {
  if (!value) return null;
  const match = value.match(/^(\d+)x(\d+)$/);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

function splitTopLevelComma(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if ((ch === ')' || ch === ']') && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}
