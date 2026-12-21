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

const EXTENSION_VIDEO_CODEC = 'libx264';
const EXTENSION_VIDEO_PRESET = 'medium';
const EXTENSION_VIDEO_CRF = '12';
const EXTENSION_VIDEO_MAXRATE = '20M';
const EXTENSION_VIDEO_BUFSIZE = '40M';
const EXTENSION_AUDIO_BITRATE = '256k';
const EXTENSION_AUDIO_CHANNELS = '2';
const EXTENSION_AUDIO_SAMPLE_RATE = '48000';

const VALID_COLOR_RANGES = new Set(['tv', 'pc']);
const VALID_COLOR_SPACES = new Set([
  'bt709', 'fcc', 'bt470bg', 'smpte170m', 'smpte240m',
  'ycgco', 'bt2020nc', 'bt2020c', 'smpte2085',
  'chroma-derived-nc', 'chroma-derived-c', 'ictcp'
]);
const VALID_COLOR_PRIMARIES = new Set([
  'bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m',
  'film', 'bt2020', 'smpte428', 'smpte431', 'smpte432',
  'jedec-p22', 'ebu3213'
]);
const VALID_COLOR_TRCS = new Set([
  'bt709', 'gamma22', 'gamma28', 'smpte170m', 'smpte240m',
  'linear', 'log100', 'log316', 'iec61966-2-4', 'bt1361e',
  'iec61966-2-1', 'bt2020-10', 'bt2020-12', 'smpte2084',
  'smpte428', 'arib-std-b67'
]);
const TRC_ALIASES: Record<string, string> = {
  bt470m: 'gamma22',
  bt470bg: 'gamma28'
};

const COLLAPSED_COLOR_TAGS: Record<string, { colorSpace?: string; colorPrimaries?: string; colorTrc?: string }> = {
  bt709: { colorSpace: 'bt709', colorPrimaries: 'bt709', colorTrc: 'bt709' },
  smpte170m: { colorSpace: 'smpte170m', colorPrimaries: 'smpte170m', colorTrc: 'smpte170m' },
  smpte240m: { colorSpace: 'smpte240m', colorPrimaries: 'smpte240m', colorTrc: 'smpte240m' },
  bt470bg: { colorSpace: 'bt470bg', colorPrimaries: 'bt470bg', colorTrc: 'gamma28' },
  bt470m: { colorSpace: 'fcc', colorPrimaries: 'bt470m', colorTrc: 'gamma22' }
};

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
  colorRange?: string;
  colorSpace?: string;
  colorPrimaries?: string;
  colorTrc?: string;
  width?: number;
  height?: number;
  sar?: string;
  fps?: number;
  tbr?: number;
  rotationDegrees?: number;
  audioCodec?: string;
  audioSampleRate?: number;
  audioChannels?: string;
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
  let colorRange: string | undefined;
  let colorSpace: string | undefined;
  let colorPrimaries: string | undefined;
  let colorTrc: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let sar: string | undefined;
  let fps: number | undefined;
  let tbr: number | undefined;
  let hasAudio = false;
  let audioCodec: string | undefined;
  let audioSampleRate: number | undefined;
  let audioChannels: string | undefined;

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
            const pixField = fields[1].trim();
            const pixMatch = pixField.match(/^([a-z0-9_]+)(?:\(([^)]*)\))?/i);
            if (pixMatch) {
              pixFmt = pixMatch[1].toLowerCase();
              if (pixMatch[2]) {
                const color = parseVideoColorMetadata(pixMatch[2]);
                colorRange = color.colorRange;
                colorSpace = color.colorSpace;
                colorPrimaries = color.colorPrimaries;
                colorTrc = color.colorTrc;
              }
            }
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
        const audioDetail = line.slice(line.indexOf('Audio:') + 'Audio:'.length);
        const audioFields = splitTopLevelComma(audioDetail);
        const rateMatch = audioDetail.match(/,\s*(\d+)\s*Hz\b/i);
        if (rateMatch) audioSampleRate = Number(rateMatch[1]);
        if (audioFields[2]) {
          const chan = audioFields[2].trim().toLowerCase();
          if (chan) audioChannels = chan;
        }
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
    colorRange,
    colorSpace,
    colorPrimaries,
    colorTrc,
    width,
    height,
    sar,
    fps,
    tbr,
    rotationDegrees,
    audioCodec,
    audioSampleRate,
    audioChannels
  };
}

export interface FramecrcVideoBounds {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  frameCount: number;
}

/**
 * Parses `ffmpeg -map 0:V:0 -c copy -f framecrc -` stdout to compute container-relative
 * primary video stream bounds `[startSeconds, endSeconds]`, exact duration, and playable frame count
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
    return discardedPackets > 0 ? { startSeconds: 0, endSeconds: 0, durationSeconds: 0, frameCount: 0 } : null;
  }
  if (lastPositiveDur === 0 && frameCount > 1 && maxEnd > minPts) {
    maxEnd += (maxEnd - minPts) / (frameCount - 1);
  }
  if (maxEnd <= minPts) return null;
  const scale = tbNum / tbDen;
  const startSeconds = minPts * scale;
  const endSeconds = maxEnd * scale;
  return { startSeconds, endSeconds, durationSeconds: endSeconds - startSeconds, frameCount };
}

export interface ExtensionTrimPlanInput {
  sourceMode: VideoExtensionSourceMode;
  videoStart: number;
  videoEnd: number;
  videoDuration: number;
  containerDuration: number;
  sourceFrameCount?: number;
  fpsMatch: boolean;
  tailSeconds: number;
  minSeconds?: number;
  targetFps?: number;
  frameGroupSize?: number;
}

export interface ExtensionTrimPlan {
  needsTrim: boolean;
  startFrame?: number;
  endFrame?: number;
  audioStartSeconds?: number;
  audioEndSeconds?: number;
  startSeconds: number;
  durationSeconds?: number;
}

/**
 * Computes frame-accurate, temporal-group-aligned trim bounds for video extension inputs.
 * When `targetFps` is configured (e.g. 24 fps with `frameGroupSize: 8`), aligns the kept
 * frame count to a whole multiple of `frameGroupSize` while preserving the exact final frame
 * and keeping `[audioStartSeconds, audioEndSeconds]` locked to the container timeline.
 */
export function computeExtensionTrimPlan(input: ExtensionTrimPlanInput): ExtensionTrimPlan {
  if (input.sourceMode === 'full_video') {
    return {
      needsTrim: false,
      startSeconds: 0,
      durationSeconds: undefined
    };
  }

  const exceedsTailVideo = input.videoDuration > input.tailSeconds + DURATION_GRACE_SECONDS;
  const exceedsTailContainer = input.containerDuration > input.tailSeconds + DURATION_GRACE_SECONDS;

  if (input.targetFps !== undefined && input.targetFps > 0) {
    const targetFps = input.targetFps;
    const groupSize = input.frameGroupSize !== undefined && input.frameGroupSize > 1
      ? Math.floor(input.frameGroupSize)
      : 1;
    const totalFrames = input.fpsMatch && input.sourceFrameCount !== undefined && input.sourceFrameCount > 0
      ? input.sourceFrameCount
      : Math.max(0, Math.round(input.videoDuration * targetFps));
    const minFrames = input.minSeconds !== undefined
      ? Math.ceil((input.minSeconds - DURATION_GRACE_SECONDS) * targetFps)
      : 1;

    if (totalFrames > 0) {
      let desiredFrames = Math.min(totalFrames, Math.round(input.tailSeconds * targetFps));

      if (groupSize > 1 && desiredFrames > 0) {
        const aligned = Math.floor(desiredFrames / groupSize) * groupSize;
        if (aligned >= minFrames && aligned > 0) {
          desiredFrames = aligned;
        }
      }

      const endFrame = totalFrames;
      const startFrame = Math.max(0, endFrame - desiredFrames);
      const keptFrames = endFrame - startFrame;
      const trimStartOffsetSeconds = startFrame / targetFps;
      const keptDurationSeconds = keptFrames / targetFps;
      const audioStartSeconds = input.videoStart + trimStartOffsetSeconds;
      const audioEndSeconds = audioStartSeconds + keptDurationSeconds;
      const needsTrim = startFrame > 0 || endFrame < totalFrames || exceedsTailVideo || exceedsTailContainer;

      return {
        needsTrim,
        startFrame,
        endFrame,
        audioStartSeconds,
        audioEndSeconds,
        startSeconds: audioStartSeconds,
        durationSeconds: keptDurationSeconds
      };
    }
  }

  const trimmedStartSeconds = exceedsTailVideo
    ? Math.max(0, input.videoEnd - input.tailSeconds)
    : exceedsTailContainer
      ? Math.max(0, input.videoStart)
      : 0;
  const durationSeconds = exceedsTailVideo || exceedsTailContainer
    ? Math.max(0, input.videoEnd - trimmedStartSeconds)
    : undefined;
  return {
    needsTrim: trimmedStartSeconds > 0 || durationSeconds !== undefined,
    startSeconds: trimmedStartSeconds,
    durationSeconds
  };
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

      const targetDims = parseDimensions(input.spec?.exactResolutionByRatio?.[input.targetRatio]);
      const targetFps = input.spec?.fps;
      const frameGroupSize = input.spec?.frameGroupSize;
      const requiresZeroRotation = Boolean(input.spec?.zeroRotation);

      const isRgbPixFmt = Boolean(probe.pixFmt && /^(?:gbr|rgb|bgr|argb|abgr|rgba|bgra)/i.test(probe.pixFmt));
      const isFullRangeInput = probe.colorRange === 'pc' || Boolean(probe.pixFmt && /^yuvj/i.test(probe.pixFmt));
      const containerOk = probe.containerFormats.some((fmt) => fmt === 'mp4' || fmt === 'mov');
      const codecOk = probe.videoCodec === 'h264';
      const audioCodecOk = !probe.hasAudio || probe.audioCodec === 'aac';
      const pixFmtOk = probe.pixFmt === 'yuv420p';
      const colorRangeOk = !isFullRangeInput;
      const sarOk = !probe.sar || probe.sar === '1:1';
      const dimsMatch = !targetDims || (probe.width === targetDims.width && probe.height === targetDims.height && sarOk);
      const fpsMatch = !targetFps || (
        probe.fps !== undefined
        && Math.abs(probe.fps - targetFps) < 0.01
        && (probe.tbr === undefined || Math.abs(probe.tbr - targetFps) < 0.01)
      );
      const rotationOk = !requiresZeroRotation || !probe.rotationDegrees || Math.min(probe.rotationDegrees, 360 - probe.rotationDegrees) < 0.01;

      const exceedsTailVideo = input.sourceMode === 'tail_5s' && videoDuration > tailSeconds + DURATION_GRACE_SECONDS;
      const trimPlanInput: ExtensionTrimPlanInput = {
        sourceMode: input.sourceMode,
        videoStart,
        videoEnd,
        videoDuration,
        containerDuration: probe.durationSeconds,
        sourceFrameCount: videoBounds?.frameCount,
        fpsMatch,
        tailSeconds,
        minSeconds,
        targetFps,
        frameGroupSize
      };
      const trimPlan = computeExtensionTrimPlan(trimPlanInput);

      const readExtractedAudio = async (): Promise<ExtractedAudioWav | undefined> => {
        if (!hasExtractedAudioFile) return undefined;
        return {
          bytes: await fs.readFile(audioOutputPath),
          contentType: 'audio/wav'
        };
      };

      if (!trimPlan.needsTrim && containerOk && codecOk && audioCodecOk && pixFmtOk && colorRangeOk && dimsMatch && fpsMatch && rotationOk) {
        const sourceAudio = await readExtractedAudio();
        return {
          normalized: false,
          contentType: 'video/mp4',
          ...(sourceAudio ? { sourceAudio } : {})
        };
      }

      const needsSpatialNormalization = Boolean(targetDims && (!dimsMatch || !rotationOk));

      const encode = async (plan: ExtensionTrimPlan): Promise<void> => {
        const args = ['-nostdin', '-loglevel', 'error', '-y'];
        const useFrameTrim = plan.startFrame !== undefined && plan.endFrame !== undefined;

        const scaleColorOpts: string[] = [];
        if (isRgbPixFmt) {
          scaleColorOpts.push('out_color_matrix=bt709', 'out_range=limited');
        } else if (isFullRangeInput) {
          scaleColorOpts.push('in_range=full', 'out_range=limited');
        }
        const scaleColorSuffix = scaleColorOpts.length ? `:${scaleColorOpts.join(':')}` : '';

        const spatialFilters: string[] = [];
        if (needsSpatialNormalization && targetDims) {
          if (!sarOk) {
            spatialFilters.push('scale=trunc(iw*sar/2)*2:ih');
          }
          spatialFilters.push(
            `scale=${targetDims.width}:${targetDims.height}:force_original_aspect_ratio=decrease${scaleColorSuffix}`
          );
          if (scaleColorOpts.length) {
            spatialFilters.push('format=yuv420p');
          }
          spatialFilters.push(
            `pad=${targetDims.width}:${targetDims.height}:(ow-iw)/2:(oh-ih)/2`,
            'setsar=1'
          );
        } else if (scaleColorOpts.length) {
          spatialFilters.push(`scale=iw:ih${scaleColorSuffix}`, 'format=yuv420p');
        }

        if (useFrameTrim) {
          const videoFilters: string[] = ['setpts=PTS-STARTPTS'];
          if (targetFps) {
            videoFilters.push(`fps=${targetFps}:round=near:eof_action=round`);
          }
          if (plan.startFrame! > 0) {
            videoFilters.push(`trim=start_frame=${plan.startFrame}`, 'setpts=PTS-STARTPTS');
          }
          videoFilters.push(...spatialFilters);

          const needsAudioTrim = probe.hasAudio
            && plan.audioStartSeconds !== undefined
            && plan.audioEndSeconds !== undefined
            && (plan.needsTrim || plan.startFrame! > 0 || videoStart > 0 || probe.durationSeconds > videoDuration + DURATION_GRACE_SECONDS);

          const filterParts = [`[0:V:0]${videoFilters.join(',')}[v]`];
          if (needsAudioTrim) {
            const audioStart = plan.audioStartSeconds!.toFixed(6);
            const audioEnd = plan.audioEndSeconds!.toFixed(6);
            filterParts.push(
              `[0:a:0]atrim=start=${audioStart}:end=${audioEnd},asetpts=PTS-${audioStart}/TB,aresample=async=1:first_pts=0[a]`
            );
          }

          args.push('-i', inputPath, '-filter_complex', filterParts.join(';'), '-map', '[v]');
          if (needsAudioTrim) {
            args.push('-map', '[a]');
          } else if (probe.hasAudio) {
            args.push('-map', '0:a:0?');
          }
        } else {
          if (plan.startSeconds > 0) {
            args.push('-ss', plan.startSeconds.toFixed(3));
          }
          args.push('-i', inputPath, '-map', '0:V:0');
          if (probe.hasAudio) {
            args.push('-map', '0:a:0?');
          }
          if (plan.durationSeconds !== undefined) {
            args.push('-t', plan.durationSeconds.toFixed(3));
          }
          const vfFilters = [...spatialFilters];
          if (targetFps) {
            vfFilters.push(`fps=${targetFps}:round=near:eof_action=round`);
          }
          if (vfFilters.length) {
            args.push('-vf', vfFilters.join(','));
          }
        }

        if (requiresZeroRotation) {
          args.push('-metadata:s:v', 'rotate=0');
        }
        args.push(
          '-c:v', EXTENSION_VIDEO_CODEC,
          '-preset', EXTENSION_VIDEO_PRESET,
          '-crf', EXTENSION_VIDEO_CRF,
          '-maxrate', EXTENSION_VIDEO_MAXRATE,
          '-bufsize', EXTENSION_VIDEO_BUFSIZE,
          '-pix_fmt', 'yuv420p'
        );
        if (targetFps) {
          args.push('-r', String(targetFps));
        }
        const outColorSpace = isRgbPixFmt ? 'bt709' : probe.colorSpace;
        const outColorRange = (isRgbPixFmt || isFullRangeInput || probe.colorRange === 'tv') ? 'tv' : undefined;
        if (outColorSpace) {
          args.push('-colorspace', outColorSpace);
        }
        if (probe.colorPrimaries) {
          args.push('-color_primaries', probe.colorPrimaries);
        }
        if (probe.colorTrc) {
          args.push('-color_trc', probe.colorTrc);
        }
        if (outColorRange) {
          args.push('-color_range', outColorRange);
        }
        if (probe.hasAudio) {
          args.push(
            '-c:a', 'aac',
            '-b:a', EXTENSION_AUDIO_BITRATE,
            '-ac', EXTENSION_AUDIO_CHANNELS,
            '-ar', EXTENSION_AUDIO_SAMPLE_RATE
          );
        }
        args.push('-movflags', '+faststart', outputPath);
        await runFfmpeg(ffmpeg, args, { timeoutMs, signal: input.signal, label: 'Video extension preprocessing' });
      };

      const inspectOutput = async (): Promise<{ bounds: FramecrcVideoBounds | null; hasPlayableVideo: boolean; durationSeconds: number }> => {
        const bounds = await probeVideoStreamBounds(outputPath, input.signal);
        if (bounds !== null) {
          return {
            bounds,
            hasPlayableVideo: bounds.frameCount > 0 && bounds.durationSeconds > 0,
            durationSeconds: bounds.durationSeconds
          };
        }
        const outProbe = await probePath(outputPath, input.signal);
        return {
          bounds: null,
          hasPlayableVideo: outProbe.hasVideo && outProbe.durationSeconds > 0,
          durationSeconds: outProbe.hasVideo ? outProbe.durationSeconds : 0
        };
      };

      let activePlan = trimPlan;
      await encode(activePlan);

      let outputInfo = await inspectOutput();
      const expectedFrames = activePlan.startFrame !== undefined && activePlan.endFrame !== undefined
        ? activePlan.endFrame - activePlan.startFrame
        : undefined;
      const frameMismatch = expectedFrames !== undefined
        && outputInfo.bounds !== null
        && outputInfo.bounds.frameCount > 0
        && (
          outputInfo.bounds.frameCount !== expectedFrames
          || (frameGroupSize !== undefined && frameGroupSize > 1 && outputInfo.bounds.frameCount % frameGroupSize !== 0)
        );
      if (targetFps && activePlan.startFrame !== undefined && frameMismatch && outputInfo.bounds) {
        // If an fps-converted / VFR stream produced slightly fewer or more frames than estimated,
        // re-trim once using the measured post-conversion frame total so we keep exact tail frames
        // and whole temporal groups through the true final frame.
        const measuredTotalFrames = activePlan.startFrame + outputInfo.bounds.frameCount;
        const adjustedPlan = computeExtensionTrimPlan({
          ...trimPlanInput,
          sourceFrameCount: measuredTotalFrames,
          fpsMatch: true
        });
        if (adjustedPlan.startFrame !== activePlan.startFrame) {
          activePlan = adjustedPlan;
          await encode(activePlan);
          outputInfo = await inspectOutput();
        }
      }

      const canUseFullVideo = maxSeconds === undefined || maxObservedDuration <= maxSeconds + DURATION_GRACE_SECONDS;
      const outTooShort = !outputInfo.hasPlayableVideo
        || (minSeconds !== undefined && outputInfo.durationSeconds < minSeconds - DURATION_GRACE_SECONDS);

      if (outTooShort) {
        if (activePlan.needsTrim && !exceedsTailVideo && canUseFullVideo) {
          activePlan = computeExtensionTrimPlan({
            ...trimPlanInput,
            sourceMode: 'full_video',
            frameGroupSize: undefined
          });
          await encode(activePlan);
          outputInfo = await inspectOutput();
          if (!outputInfo.hasPlayableVideo) {
            throw new VideoProviderError('Video extension preprocessing produced no playable video frames.');
          }
          if (minSeconds !== undefined && outputInfo.durationSeconds < minSeconds - DURATION_GRACE_SECONDS) {
            throw new VideoProviderError(
              `Source video stream is shorter than ${minSeconds}s after normalization; ${input.modelName} requires at least ${minSeconds}s.`
            );
          }
        } else if (!outputInfo.hasPlayableVideo) {
          throw new VideoProviderError('Video extension preprocessing produced no playable video frames.');
        } else if (activePlan.needsTrim && minSeconds !== undefined) {
          throw new VideoProviderError(
            `Trimmed ${tailSeconds}s tail segment was shorter than ${minSeconds}s; ${input.modelName} requires at least ${minSeconds}s.${exceedsTailVideo && canUseFullVideo ? ' Switch to "Full video" mode instead.' : ''}`
          );
        } else if (minSeconds !== undefined) {
          throw new VideoProviderError(
            `Source video stream is shorter than ${minSeconds}s after normalization; ${input.modelName} requires at least ${minSeconds}s.`
          );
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

interface VideoColorMetadata {
  colorRange?: string;
  colorSpace?: string;
  colorPrimaries?: string;
  colorTrc?: string;
}

function parseVideoColorMetadata(raw: string): VideoColorMetadata {
  const result: VideoColorMetadata = {};
  for (const rawToken of raw.split(',')) {
    const token = rawToken.trim().toLowerCase();
    if (!token) continue;
    if (!result.colorRange && VALID_COLOR_RANGES.has(token)) {
      result.colorRange = token;
      continue;
    }
    if (token.includes('/')) {
      const parts = token.split('/').map((part) => part.trim());
      if (parts.length === 3) {
        if (!result.colorSpace && VALID_COLOR_SPACES.has(parts[0])) result.colorSpace = parts[0];
        if (!result.colorPrimaries && VALID_COLOR_PRIMARIES.has(parts[1])) result.colorPrimaries = parts[1];
        const trc = TRC_ALIASES[parts[2]] ?? parts[2];
        if (!result.colorTrc && VALID_COLOR_TRCS.has(trc)) result.colorTrc = trc;
      }
      continue;
    }
    const collapsed = COLLAPSED_COLOR_TAGS[token];
    if (collapsed) {
      if (!result.colorSpace && collapsed.colorSpace) result.colorSpace = collapsed.colorSpace;
      if (!result.colorPrimaries && collapsed.colorPrimaries) result.colorPrimaries = collapsed.colorPrimaries;
      if (!result.colorTrc && collapsed.colorTrc) result.colorTrc = collapsed.colorTrc;
    }
  }
  return result;
}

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
