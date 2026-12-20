import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { defaultFfmpegPath, runFfmpeg, withTempDir } from './ffmpeg.js';

const THUMBNAIL_MAX_EDGE_PX = 320;
const THUMBNAIL_WEBP_QUALITY = 78;
const FFMPEG_TIMEOUT_MS = 30_000;

export interface VideoThumbnail {
  bytes: Buffer;
  contentType: 'image/webp';
  width?: number;
  height?: number;
}

/**
 * Extract the first frame of an MP4 and encode it as a resized webp thumbnail.
 * Gemini video models (Veo, Omni Flash) return only an MP4 with no accompanying
 * thumbnail image, unlike BytePlus which returns a last-frame image, so Lucidio
 * derives the thumbnail here. Uses the bundled `ffmpeg-static` binary (no system
 * ffmpeg dependency) followed by the same sharp -> webp pipeline used for image
 * thumbnails in the API layer.
 */
export async function extractVideoThumbnail(mp4Bytes: Buffer): Promise<VideoThumbnail> {
  const frame = await extractFirstFramePng(mp4Bytes);
  const image = sharp(frame, { failOn: 'none' }).rotate().resize({
    width: THUMBNAIL_MAX_EDGE_PX,
    height: THUMBNAIL_MAX_EDGE_PX,
    fit: 'inside',
    withoutEnlargement: true
  }).webp({ quality: THUMBNAIL_WEBP_QUALITY });
  const { data, info } = await image.toBuffer({ resolveWithObject: true });
  return { bytes: data, contentType: 'image/webp', width: info.width, height: info.height };
}

async function extractFirstFramePng(mp4Bytes: Buffer): Promise<Buffer> {
  const ffmpeg = defaultFfmpegPath;
  if (!ffmpeg) throw new Error('ffmpeg-static binary path is unavailable.');
  // Write to a temp file: MP4 first-frame extraction is unreliable over a non-seekable stdin pipe.
  return withTempDir('lucidio-thumb-', async (dir) => {
    const input = path.join(dir, `${randomBytes(8).toString('hex')}.mp4`);
    await fs.writeFile(input, mp4Bytes);
    const maxDecodeEdge = THUMBNAIL_MAX_EDGE_PX * 2;
    const result = await runFfmpeg(
      ffmpeg,
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-i',
        input,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${maxDecodeEdge},iw)':'min(${maxDecodeEdge},ih)':force_original_aspect_ratio=decrease`,
        '-f',
        'image2',
        '-c:v',
        'png',
        'pipe:1'
      ],
      { timeoutMs: FFMPEG_TIMEOUT_MS, captureStdout: true, maxStdoutBytes: 20 * 1024 * 1024, label: 'Video thumbnail extraction' }
    );
    if (result.stdout.length === 0) throw new Error('Video thumbnail extraction produced empty output.');
    return result.stdout;
  });
}
