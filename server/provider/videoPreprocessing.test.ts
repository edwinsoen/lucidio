import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import ffmpegStatic from 'ffmpeg-static';
import { CatalogError, loadModelCatalog } from '../modelCatalog.js';
import { VideoProviderError } from './videoAdapter.js';
import {
  computeExtensionTrimPlan,
  createVideoPreprocessor,
  hasValidAudioMagicBytes,
  InvalidMediaError,
  parseFfmpegProbeOutput,
  parseFramecrcVideoBounds,
  probeMedia
} from './videoPreprocessing.js';

const catalog = loadModelCatalog();
const museModel = catalog.models.find((entry) => entry.id === 'meta/muse-video-2')!;
const museSpec = museModel.capabilities.extensionInput!;

function resolveFfmpegBinary(): string | null {
  const staticPath = ffmpegStatic as unknown as string | null;
  if (staticPath && fs.existsSync(staticPath)) return staticPath;
  const probe = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' });
  const sysPath = probe.status === 0 ? probe.stdout.trim() : '';
  return sysPath && fs.existsSync(sysPath) ? sysPath : null;
}

const ffmpegBinary = resolveFfmpegBinary();

function synthMedia(args: string[], ext: string): Buffer {
  assert.ok(ffmpegBinary, 'ffmpeg binary is required for media synthesis test');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-synth-'));
  const outPath = path.join(dir, `fixture.${ext}`);
  try {
    const res = spawnSync(ffmpegBinary, ['-nostdin', '-loglevel', 'error', '-y', ...args, outPath], { encoding: 'utf8' });
    assert.equal(res.status, 0, `ffmpeg fixture generation failed: ${res.stderr}`);
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('videoPreprocessing parsers & validators', () => {
  it('parses ffmpeg stderr output for container, video, audio, color tags, pixFmt, SAR, fps/tbr (including k-suffix), and primary-stream rotation metadata', () => {
    assert.equal(museSpec.frameGroupSize, 8);
    const sample = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Metadata:
    comment         : displaymatrix: rotation of 180.00 degrees
  Duration: 00:00:14.25, start: 0.000000, bitrate: 1500 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 1400 kb/s, 23.98 fps, 23.98 tbr, 24000 tbn (default)
    Metadata:
      rotate          : 90
    Side data:
      displaymatrix: rotation of -90.00 degrees
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)
  Stream #0:2: Video: mjpeg, yuvj420p, 300x300 (attached pic)
    Metadata:
      rotate          : 180
`;
    const parsed = parseFfmpegProbeOutput(sample);
    assert.equal(parsed.durationSeconds, 14.25);
    assert.deepEqual(parsed.containerFormats, ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2']);
    assert.equal(parsed.hasVideo, true);
    assert.equal(parsed.hasAudio, true);
    assert.equal(parsed.videoCodec, 'h264');
    assert.equal(parsed.pixFmt, 'yuv420p');
    assert.equal(parsed.colorRange, 'tv');
    assert.equal(parsed.colorSpace, 'bt709');
    assert.equal(parsed.colorPrimaries, 'bt709');
    assert.equal(parsed.colorTrc, 'bt709');
    assert.equal(parsed.width, 1920);
    assert.equal(parsed.height, 1080);
    assert.equal(parsed.sar, '1:1');
    assert.equal(parsed.fps, 23.98);
    assert.equal(parsed.tbr, 23.98);
    assert.equal(parsed.rotationDegrees, 270);
    assert.equal(parsed.audioCodec, 'aac');
    assert.equal(parsed.audioSampleRate, 48000);
    assert.equal(parsed.audioChannels, 'stereo');

    const museTagged = parseFfmpegProbeOutput(`
Input #0, mov,mp4, from 'muse.mp4':
  Duration: 00:00:10.00, start: 0.000000
  Stream #0:0: Video: h264, yuv420p(tv, smpte170m/bt709/bt709, progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
`);
    assert.equal(museTagged.colorRange, 'tv');
    assert.equal(museTagged.colorSpace, 'smpte170m');
    assert.equal(museTagged.colorPrimaries, 'bt709');
    assert.equal(museTagged.colorTrc, 'bt709');

    const pcBt470bg = parseFfmpegProbeOutput(`
Input #0, mov,mp4, from 'pc.mp4':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: h264, yuvj420p(pc, bt470bg, progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
`);
    assert.equal(pcBt470bg.colorRange, 'pc');
    assert.equal(pcBt470bg.colorSpace, 'bt470bg');
    assert.equal(pcBt470bg.colorPrimaries, 'bt470bg');
    assert.equal(pcBt470bg.colorTrc, 'gamma28');

    const partialUnknown = parseFfmpegProbeOutput(`
Input #0, mov,mp4, from 'partial.mp4':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: h264, yuv420p(tv, bt709/unknown/unknown, left, progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
`);
    assert.equal(partialUnknown.colorRange, 'tv');
    assert.equal(partialUnknown.colorSpace, 'bt709');
    assert.equal(partialUnknown.colorPrimaries, undefined);
    assert.equal(partialUnknown.colorTrc, undefined);

    const gbrTriple = parseFfmpegProbeOutput(`
Input #0, mov,mp4, from 'rgb.mp4':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: h264, gbrp(pc, gbr/bt709/bt709, progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
`);
    assert.equal(gbrTriple.pixFmt, 'gbrp');
    assert.equal(gbrTriple.colorRange, 'pc');
    assert.equal(gbrTriple.colorSpace, undefined);
    assert.equal(gbrTriple.colorPrimaries, 'bt709');
    assert.equal(gbrTriple.colorTrc, 'bt709');

    const trcAliases = parseFfmpegProbeOutput(`
Input #0, mov,mp4, from 'ntsc.mp4':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: h264, yuv420p(tv, smpte170m/bt470m/bt470m, progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
`);
    assert.equal(trcAliases.colorSpace, 'smpte170m');
    assert.equal(trcAliases.colorPrimaries, 'bt470m');
    assert.equal(trcAliases.colorTrc, 'gamma22');

    const palTriple = parseFfmpegProbeOutput(`
Input #0, mov,mp4, from 'pal.mp4':
  Duration: 00:00:05.00, start: 0.000000
  Stream #0:0: Video: h264, yuv420p(tv, bt470bg/bt470bg/bt470bg, progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
`);
    assert.equal(palTriple.colorSpace, 'bt470bg');
    assert.equal(palTriple.colorPrimaries, 'bt470bg');
    assert.equal(palTriple.colorTrc, 'gamma28');

    const vfrSample = `
Input #0, mov,mp4, from 'vfr.mp4':
  Duration: 00:00:06.00, start: 0.000000
  Stream #0:0: Video: h264, yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 90k tbr, 90k tbn
`;
    const parsedVfr = parseFfmpegProbeOutput(vfrSample);
    assert.equal(parsedVfr.fps, 24);
    assert.equal(parsedVfr.tbr, 90000);
    assert.equal(parsedVfr.colorRange, undefined);
    assert.equal(parsedVfr.colorSpace, undefined);
    assert.equal(parsedVfr.colorPrimaries, undefined);
    assert.equal(parsedVfr.colorTrc, undefined);
  });

  it('rejects invalid extensionInput.frameGroupSize values in model catalog YAML', () => {
    const baseYaml = fs.readFileSync(path.resolve(process.cwd(), 'server/model-catalog.yaml'), 'utf8');
    assert.ok(baseYaml.includes('frameGroupSize: 8'), 'expected frameGroupSize: 8 in server/model-catalog.yaml');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-catalog-'));
    try {
      for (const badValue of ['0', '-8', '2.5', '"8"']) {
        const tmpYaml = path.join(dir, `catalog-${badValue.replace(/[^a-z0-9]/gi, '_')}.yaml`);
        fs.writeFileSync(tmpYaml, baseYaml.replace('frameGroupSize: 8', `frameGroupSize: ${badValue}`));
        assert.throws(
          () => loadModelCatalog(tmpYaml),
          (err: unknown) => err instanceof CatalogError && /frameGroupSize/.test(err.details ?? err.message),
          `expected CatalogError for frameGroupSize: ${badValue}`
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses exact video stream bounds and playable frame count from framecrc output including B-frame reordering and blank PTS columns', () => {
    const sample = `
#tb 0: 1/12288
0,      -1024,          0,      512,     8962, 0x93e00110
0,      46592,      48640,      512,      656, 0xac5f4bd9, F=0x0
0,      47616,      48128,      512,      262, 0x948b7da9, F=0x0
`;
    assert.deepEqual(parseFramecrcVideoBounds(sample), { startSeconds: 0, endSeconds: 4, durationSeconds: 4, frameCount: 3 });
    const blankPtsSample = `
#tb 0: 1/12288
0,      46080,           ,      512,      100, 0x01
0,      46592,      46592,      512,      100, 0x02
`;
    const blankBounds = parseFramecrcVideoBounds(blankPtsSample);
    assert.ok(blankBounds && Math.abs(blankBounds.durationSeconds - 1024 / 12288) < 1e-9 && blankBounds.frameCount === 2);
    const editListSample = `
#tb 0: 1/1000000
0,   -2000000,   -2000000,    41667,      807, 0xda763a95, F=0x5
0,     -41667,     -41667,    41667,       11, 0x0df903ad, F=0x4
0,          0,          0,    41667,       11, 0x099302cc, F=0x0
0,    4958333,    4958333,    41667,       11, 0x0df303ac, F=0x0
`;
    assert.deepEqual(parseFramecrcVideoBounds(editListSample), { startSeconds: 0, endSeconds: 5, durationSeconds: 5, frameCount: 2 });
    const allDiscardedSample = `
#tb 0: 1/1000000
0,   -1000000,   -1000000,    41667,      807, 0xda763a95, F=0x5
`;
    assert.deepEqual(parseFramecrcVideoBounds(allDiscardedSample), { startSeconds: 0, endSeconds: 0, durationSeconds: 0, frameCount: 0 });
    assert.equal(parseFramecrcVideoBounds('no header'), null);
  });

  it('computes 8-frame-aligned tail trim windows while preserving final frames and container-relative audio bounds', () => {
    const tailFrom30s = computeExtensionTrimPlan({
      sourceMode: 'tail_5s',
      videoStart: 0,
      videoEnd: 30,
      videoDuration: 30,
      containerDuration: 30,
      sourceFrameCount: 720,
      fpsMatch: true,
      tailSeconds: 5,
      minSeconds: 4,
      targetFps: 24,
      frameGroupSize: 8
    });
    assert.equal(tailFrom30s.needsTrim, true);
    assert.equal(tailFrom30s.startFrame, 600);
    assert.equal(tailFrom30s.endFrame, 720);
    assert.equal(tailFrom30s.audioStartSeconds, 25);
    assert.equal(tailFrom30s.audioEndSeconds, 30);

    // 4.5s (108 frames) aligns to 104 frames (13 * 8) by dropping 4 leading frames so the final frame stays intact.
    const tailFrom45s = computeExtensionTrimPlan({
      sourceMode: 'tail_5s',
      videoStart: 2,
      videoEnd: 6.5,
      videoDuration: 4.5,
      containerDuration: 6.5,
      sourceFrameCount: 108,
      fpsMatch: true,
      tailSeconds: 5,
      minSeconds: 4,
      targetFps: 24,
      frameGroupSize: 8
    });
    assert.equal(tailFrom45s.needsTrim, true);
    assert.equal(tailFrom45s.startFrame, 4);
    assert.equal(tailFrom45s.endFrame, 108);
    assert.equal((tailFrom45s.endFrame! - tailFrom45s.startFrame!) % 8, 0);
    assert.ok(Math.abs(tailFrom45s.audioStartSeconds! - (2 + 4 / 24)) < 1e-9);
    assert.ok(Math.abs(tailFrom45s.audioEndSeconds! - 6.5) < 1e-9);

    // Conforming 5.0s (120 frames) clip in tail_5s needs no trim.
    const conforming5s = computeExtensionTrimPlan({
      sourceMode: 'tail_5s',
      videoStart: 0,
      videoEnd: 5,
      videoDuration: 5,
      containerDuration: 5,
      sourceFrameCount: 120,
      fpsMatch: true,
      tailSeconds: 5,
      minSeconds: 4,
      targetFps: 24,
      frameGroupSize: 8
    });
    assert.equal(conforming5s.needsTrim, false);
    assert.equal(conforming5s.startFrame, 0);
    assert.equal(conforming5s.endFrame, 120);

    // Non-24fps 7.7s clip converts to ~185 frames and trims last 120 frames (15 * 8).
    const converted30fps = computeExtensionTrimPlan({
      sourceMode: 'tail_5s',
      videoStart: 0,
      videoEnd: 7.7,
      videoDuration: 7.7,
      containerDuration: 7.7,
      sourceFrameCount: 231,
      fpsMatch: false,
      tailSeconds: 5,
      minSeconds: 4,
      targetFps: 24,
      frameGroupSize: 8
    });
    assert.equal(converted30fps.needsTrim, true);
    assert.equal(converted30fps.startFrame, 65);
    assert.equal(converted30fps.endFrame, 185);

    // full_video mode must not trim frames even when duration is not a multiple of frameGroupSize.
    const fullVideo45s = computeExtensionTrimPlan({
      sourceMode: 'full_video',
      videoStart: 0,
      videoEnd: 4.5,
      videoDuration: 4.5,
      containerDuration: 4.5,
      sourceFrameCount: 108,
      fpsMatch: false,
      tailSeconds: 5,
      minSeconds: 4,
      targetFps: 24,
      frameGroupSize: 8
    });
    assert.equal(fullVideo45s.needsTrim, false);
    assert.equal(fullVideo45s.startFrame, undefined);
    assert.equal(fullVideo45s.endFrame, undefined);
  });

  it('ignores attached album-art streams and non-primary stream rotation when probing media', () => {
    const sample = `
Input #0, mp3, from 'voice.mp3':
  Duration: 00:00:08.40, start: 0.025057, bitrate: 128 kb/s
  Stream #0:0: Audio: mp3, 44100 Hz, stereo, fltp, 128 kb/s
  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc), 300x300, 90k tbr, 90k tbn (attached pic)
    Metadata:
      rotate          : 90
`;
    const parsed = parseFfmpegProbeOutput(sample);
    assert.deepEqual(parsed.containerFormats, ['mp3']);
    assert.equal(parsed.hasAudio, true);
    assert.equal(parsed.hasVideo, false);
    assert.equal(parsed.rotationDegrees, undefined);
    assert.equal(parsed.durationSeconds, 8.4);

    const secondaryRotated = `
Input #0, mov,mp4, from 'clip.mp4':
  Duration: 00:00:06.00, start: 0.000000
  Stream #0:0: Video: h264, yuv420p, 1280x720 [SAR 1:1 DAR 16:9], 24 fps, 24 tbr
  Stream #0:1: Video: mjpeg, yuvj420p, 320x180 (attached pic)
    Side data:
      displaymatrix: rotation of -90.00 degrees
`;
    const parsedSecondary = parseFfmpegProbeOutput(secondaryRotated);
    assert.equal(parsedSecondary.rotationDegrees, 0);
  });

  it('validates WAV and MP3 magic bytes', () => {
    assert.equal(hasValidAudioMagicBytes(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), 'audio/wav'), true);
    assert.equal(hasValidAudioMagicBytes(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), 'audio/mpeg'), true);
    assert.equal(hasValidAudioMagicBytes(Buffer.from([0xff, 0xfb, 0x90, 0x00]), 'audio/mpeg'), true);
    assert.equal(hasValidAudioMagicBytes(Buffer.from('not-audio-data'), 'audio/wav'), false);
    assert.equal(hasValidAudioMagicBytes(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '), 'audio/mpeg'), false);
  });
});

describe('videoPreprocessing with ffmpeg', { skip: !ffmpegBinary }, () => {
  const preprocessor = createVideoPreprocessor({ ffmpegPath: ffmpegBinary });
  const probe = (bytes: Buffer, ext: string) => probeMedia(bytes, ext, { ffmpegPath: ffmpegBinary });

  it('trims an 8s 1080p 30fps video to a 5s 1280x720 24fps zero-rotation MP4 in tail_5s mode and extracts WAV audio in one pass', async () => {
    const sourceMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=30:duration=8',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'
    ], 'mp4');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: sourceMp4,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName,
      sourceAudio: 'optional'
    });

    assert.equal(prepared.normalized, true);
    assert.ok(prepared.bytes && prepared.bytes.length > 0);

    const outProbe = await probe(prepared.bytes!, 'mp4');
    assert.equal(outProbe.width, 1280);
    assert.equal(outProbe.height, 720);
    assert.equal(outProbe.sar, '1:1');
    assert.equal(outProbe.fps, 24);
    assert.equal(outProbe.rotationDegrees, 0);
    assert.equal(outProbe.hasAudio, true);
    assert.ok(outProbe.durationSeconds >= 4.5 && outProbe.durationSeconds <= 5.5, `expected ~5s tail, got ${outProbe.durationSeconds}`);
    const out30Frames = spawnSync(ffmpegBinary!, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'], {
      input: prepared.bytes!,
      encoding: 'utf8'
    });
    assert.equal(out30Frames.status, 0, out30Frames.stderr);
    const out30Bounds = parseFramecrcVideoBounds(out30Frames.stdout);
    assert.ok(out30Bounds);
    assert.equal(out30Bounds!.frameCount, 120);
    assert.equal(out30Bounds!.frameCount % 8, 0);

    assert.ok(prepared.sourceAudio);
    assert.equal(prepared.sourceAudio!.contentType, 'audio/wav');
    assert.equal(hasValidAudioMagicBytes(prepared.sourceAudio!.bytes, 'audio/wav'), true);
    const wavProbe = await probe(prepared.sourceAudio!.bytes, 'wav');
    assert.equal(wavProbe.hasAudio, true);
    assert.ok(wavProbe.durationSeconds >= 7.5 && wavProbe.durationSeconds <= 8.5);
  });

  it('passes through an already-conforming 720p 24fps H.264 clip in full_video mode without re-encoding', async () => {
    const conformingMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'
    ], 'mp4');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: conformingMp4,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });

    assert.equal(prepared.normalized, false);
    assert.equal(prepared.bytes, undefined);
  });

  it('normalizes rotated, anamorphic (SAR 2:1), and 23.976fps clips to 1280x720 SAR 1:1 24fps zero-rotation', async () => {
    const baseMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p'
    ], 'mp4');
    const rotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-rot-'));
    let rotatedMp4: Buffer;
    try {
      const basePath = path.join(rotDir, 'base.mp4');
      const rotPath = path.join(rotDir, 'rot.mp4');
      fs.writeFileSync(basePath, baseMp4);
      const rotRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-loglevel', 'error', '-y',
        '-noautorotate', '-display_rotation', '90',
        '-i', basePath, '-c:v', 'copy', rotPath
      ], { encoding: 'utf8' });
      assert.equal(rotRes.status, 0, `failed to write rotated fixture: ${rotRes.stderr}`);
      rotatedMp4 = fs.readFileSync(rotPath);
    } finally {
      fs.rmSync(rotDir, { recursive: true, force: true });
    }
    const rawRotProbe = await probe(rotatedMp4, 'mp4');
    assert.equal(rawRotProbe.rotationDegrees, 90);

    const prepRotated = await preprocessor.prepareExtensionSourceVideo({
      bytes: rotatedMp4,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepRotated.normalized, true);
    const rotProbe = await probe(prepRotated.bytes!, 'mp4');
    assert.equal(rotProbe.width, 1280);
    assert.equal(rotProbe.height, 720);
    assert.equal(rotProbe.sar, '1:1');
    assert.equal(rotProbe.rotationDegrees, 0);

    const anamorphicMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-vf', 'setsar=2/1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p'
    ], 'mp4');
    const rawAnaProbe = await probe(anamorphicMp4, 'mp4');
    assert.equal(rawAnaProbe.sar, '2:1');
    const prepAnamorphic = await preprocessor.prepareExtensionSourceVideo({
      bytes: anamorphicMp4,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepAnamorphic.normalized, true);
    const anaProbe = await probe(prepAnamorphic.bytes!, 'mp4');
    assert.equal(anaProbe.width, 1280);
    assert.equal(anaProbe.height, 720);
    assert.equal(anaProbe.sar, '1:1');

    const ntscMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24000/1001:duration=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p'
    ], 'mp4');
    const prepNtsc = await preprocessor.prepareExtensionSourceVideo({
      bytes: ntscMp4,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepNtsc.normalized, true);
    const ntscProbe = await probe(prepNtsc.bytes!, 'mp4');
    assert.equal(ntscProbe.fps, 24);
  });

  it('uses actual video stream duration when trailing audio exceeds video length', async () => {
    // 5.0s video + 7.0s audio: tail_5s must keep full 5.0s video (not seek 2s in and emit 3.0s video),
    // cap output MP4 to ~5s, and extract the full ~7s source audio WAV.
    const trail5v7a = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const prep5v7a = await preprocessor.prepareExtensionSourceVideo({
      bytes: trail5v7a,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName,
      sourceAudio: 'required'
    });
    assert.equal(prep5v7a.normalized, true);
    const out5v7a = await probe(prep5v7a.bytes!, 'mp4');
    assert.ok(out5v7a.durationSeconds >= 4.8 && out5v7a.durationSeconds <= 5.2, `expected ~5s output, got ${out5v7a.durationSeconds}`);
    const outFrames = spawnSync(ffmpegBinary!, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'], {
      input: prep5v7a.bytes!,
      encoding: 'utf8'
    });
    const outVidDur = parseFramecrcVideoBounds(outFrames.stdout)?.durationSeconds ?? null;
    assert.ok(outVidDur !== null && outVidDur >= 4.8 && outVidDur <= 5.2, `expected ~5s video stream, got ${outVidDur}`);
    assert.ok(prep5v7a.sourceAudio);
    const fullWavProbe = await probe(prep5v7a.sourceAudio!.bytes, 'wav');
    assert.ok(fullWavProbe.durationSeconds >= 6.8 && fullWavProbe.durationSeconds <= 7.2);

    const lastFrameRgb = (mp4Bytes: Buffer): [number, number, number] => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-rgb-'));
      try {
        const p = path.join(dir, 'clip.mp4');
        fs.writeFileSync(p, mp4Bytes);
        const res = spawnSync(ffmpegBinary!, [
          '-nostdin', '-loglevel', 'error', '-sseof', '-0.1', '-i', p,
          '-vframes', '1', '-vf', 'scale=16:9', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
        ]);
        assert.equal(res.status, 0, res.stderr?.toString());
        return [res.stdout[0], res.stdout[1], res.stdout[2]];
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    // Delayed video PTS (2..10s: 6s red + 2s blue) + 10s audio (0..10s): tail_5s must keep the final blue frames, not drop them.
    const delayed8s = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=6',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:d=10',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,setpts=PTS+2/TB[v]',
      '-map', '[v]', '-map', '2:a', '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const prepDelayed8s = await preprocessor.prepareExtensionSourceVideo({
      bytes: delayed8s,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepDelayed8s.normalized, true);
    const [r8, g8, b8] = lastFrameRgb(prepDelayed8s.bytes!);
    assert.ok(b8 > 200 && r8 < 40 && g8 < 40, `expected blue final frame for 8s delayed clip, got RGB(${r8},${g8},${b8})`);

    // Delayed 4.5s video (2..6.5s: 2.5s red + 2s blue) + 6.5s audio (0..6.5s): tail_5s must keep all 4.5s ending on blue.
    const delayed45s = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=2.5',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:d=6.5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,setpts=PTS+2/TB[v]',
      '-map', '[v]', '-map', '2:a', '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const prepDelayed45s = await preprocessor.prepareExtensionSourceVideo({
      bytes: delayed45s,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepDelayed45s.normalized, true);
    const [r45, g45, b45] = lastFrameRgb(prepDelayed45s.bytes!);
    assert.ok(b45 > 200 && r45 < 40 && g45 < 40, `expected blue final frame for 4.5s delayed clip, got RGB(${r45},${g45},${b45})`);

    // 3.0s video + 5.0s audio: must be rejected despite 5.0s container duration.
    const trail3v5a = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: trail3v5a,
        sourceMode: 'full_video',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName
      }),
      (err: unknown) => err instanceof VideoProviderError && /requires at least 4s/.test(err.publicMessage)
    );
    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: trail3v5a,
        sourceMode: 'tail_5s',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName
      }),
      (err: unknown) => err instanceof VideoProviderError && /requires at least 4s/.test(err.publicMessage)
    );

    // Exact 4.0s video + 6.0s audio: must NOT be falsely rejected at the 4s boundary.
    const trail4v6a = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const prep4v6a = await preprocessor.prepareExtensionSourceVideo({
      bytes: trail4v6a,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prep4v6a.normalized, false);

    // Edit-list discarding first 2s of a 4.5s track leaves only 2.5s playable video (must fail fast as <4s).
    const editListTooShort = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=2.5',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:d=6.5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,setpts=PTS-2/TB[v]',
      '-map', '[v]', '-map', '2:a', '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: editListTooShort,
        sourceMode: 'tail_5s',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName
      }),
      (err: unknown) => err instanceof VideoProviderError && /Source video is 2\.\d{2}s; Muse Video 2 requires at least 4s/.test(err.publicMessage)
    );

    // Edit-list discarding first 2s of a 7s track leaves 5.0s playable video + 7s audio (must normalize cleanly to ~5s).
    const editList5s = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=5',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:d=7',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,setpts=PTS-2/TB[v]',
      '-map', '[v]', '-map', '2:a', '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const prepEditList5s = await preprocessor.prepareExtensionSourceVideo({
      bytes: editList5s,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepEditList5s.normalized, true);
    const outEdit5s = await probe(prepEditList5s.bytes!, 'mp4');
    assert.ok(outEdit5s.durationSeconds >= 4.8 && outEdit5s.durationSeconds <= 5.2, `expected ~5s edit-list output, got ${outEdit5s.durationSeconds}`);

    // Silent 5.0s video with sourceAudio: 'required' fails fast with VideoProviderError
    const silent5s = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'
    ], 'mp4');
    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: silent5s,
        sourceMode: 'tail_5s',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName,
        sourceAudio: 'required'
      }),
      (err: unknown) => err instanceof VideoProviderError && /no audio track.*@Audio1/i.test(err.publicMessage)
    );
  });

  it('rejects >30s clips in full_video mode and trims >30s clips to 5s in tail_5s mode', async () => {
    const longMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=black:size=320x180:rate=24:duration=31',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'
    ], 'mp4');

    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: longMp4,
        sourceMode: 'full_video',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName
      }),
      (err: unknown) => err instanceof VideoProviderError && /30s limit/.test(err.publicMessage)
    );

    const trimmed = await preprocessor.prepareExtensionSourceVideo({
      bytes: longMp4,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(trimmed.normalized, true);
    const tailProbe = await probe(trimmed.bytes!, 'mp4');
    assert.ok(tailProbe.durationSeconds >= 4.5 && tailProbe.durationSeconds <= 5.5, `expected ~5s tail, got ${tailProbe.durationSeconds}`);
  });

  it('rejects clips shorter than 4s, skips optional silent source audio, enforces maxAudioBytes, and transcodes non-AAC audio', async () => {
    const tooShortMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p'
    ], 'mp4');

    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: tooShortMp4,
        sourceMode: 'tail_5s',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName
      }),
      (err: unknown) => err instanceof VideoProviderError && /requires at least 4s/.test(err.publicMessage)
    );

    await assert.rejects(
      preprocessor.extractVideoAudioWav({ bytes: tooShortMp4 }),
      (err: unknown) => err instanceof VideoProviderError && /does not contain an audio track/.test(err.publicMessage)
    );

    // Silent 5s video with sourceAudio: 'optional' succeeds with sourceAudio === undefined
    const silent5s = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'
    ], 'mp4');
    const silentOptional = await preprocessor.prepareExtensionSourceVideo({
      bytes: silent5s,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName,
      sourceAudio: 'optional'
    });
    assert.equal(silentOptional.normalized, false);
    assert.equal(silentOptional.sourceAudio, undefined);

    // Non-AAC audio in otherwise conforming MP4 must transcode to AAC rather than pass through
    const mp3InMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'libmp3lame', '-shortest'
    ], 'mp4');
    const normMp3Audio = await preprocessor.prepareExtensionSourceVideo({
      bytes: mp3InMp4,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(normMp3Audio.normalized, true);
    const normMp3Probe = await probe(normMp3Audio.bytes!, 'mp4');
    assert.equal(normMp3Probe.audioCodec, 'aac');

    // maxAudioBytes rejects oversized WAV extraction before buffering full output into memory
    await assert.rejects(
      preprocessor.extractVideoAudioWav({ bytes: mp3InMp4, maxAudioBytes: 50_000 }),
      (err: unknown) => err instanceof VideoProviderError && /128 MiB/.test(err.publicMessage)
    );

    // Clip whose audio stream (1s, ~176 KiB WAV) is shorter than its container (6s, ~1.06 MiB if estimated
    // from container duration) must NOT be falsely rejected when the extracted WAV fits maxAudioBytes.
    const shortAudioInLongVideo = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const shortExtracted = await preprocessor.extractVideoAudioWav({ bytes: shortAudioInLongVideo, maxAudioBytes: 300_000 });
    assert.ok(shortExtracted.bytes.length > 0 && shortExtracted.bytes.length <= 300_000);
    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: mp3InMp4,
        sourceMode: 'tail_5s',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName,
        sourceAudio: 'optional',
        maxAudioBytes: 50_000
      }),
      (err: unknown) => err instanceof VideoProviderError && /128 MiB/.test(err.publicMessage)
    );
  });

  it('validates real WAV and MP3 uploads and rejects spoofed audio bytes including AAC ADTS as audio/mpeg', async () => {
    const wav = synthMedia(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-acodec', 'pcm_s16le'], 'wav');
    const validatedWav = await preprocessor.validateUploadedAudio(wav, 'audio/wav');
    assert.ok(validatedWav.durationSeconds >= 2.8 && validatedWav.durationSeconds <= 3.2);

    const mp3 = synthMedia(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame'], 'mp3');
    const validatedMp3 = await preprocessor.validateUploadedAudio(mp3, 'audio/mpeg');
    assert.ok(validatedMp3.durationSeconds >= 2.8 && validatedMp3.durationSeconds <= 3.2);

    const aacAdts = synthMedia(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac', '-f', 'adts'], 'aac');
    await assert.rejects(
      preprocessor.validateUploadedAudio(aacAdts, 'audio/mpeg'),
      (err: unknown) => err instanceof InvalidMediaError
    );

    const mp3InWav = synthMedia(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame', '-f', 'wav'], 'wav');
    await assert.rejects(
      preprocessor.validateUploadedAudio(mp3InWav, 'audio/wav'),
      (err: unknown) => err instanceof InvalidMediaError
    );

    await assert.rejects(
      preprocessor.validateUploadedAudio(Buffer.from('not a wav file'), 'audio/wav'),
      (err: unknown) => err instanceof InvalidMediaError && /do not match declared audio\/wav/.test(err.message)
    );
  });

  it('preserves source color metadata, upgrades audio to 48kHz stereo AAC, and achieves visually lossless quality with exact 8-frame tail alignment', async () => {
    const sourceMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=6',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '10', '-pix_fmt', 'yuv420p',
      '-colorspace', 'smpte170m', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-c:a', 'aac', '-ac', '1', '-ar', '44100', '-shortest'
    ], 'mp4');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: sourceMp4,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepared.normalized, true);
    assert.ok(prepared.bytes && prepared.bytes.length > 0);

    const outProbe = await probe(prepared.bytes!, 'mp4');
    assert.equal(outProbe.width, 1280);
    assert.equal(outProbe.height, 720);
    assert.equal(outProbe.fps, 24);
    assert.equal(outProbe.colorRange, 'tv');
    assert.equal(outProbe.colorSpace, 'smpte170m');
    assert.equal(outProbe.colorPrimaries, 'bt709');
    assert.equal(outProbe.colorTrc, 'bt709');
    assert.equal(outProbe.audioCodec, 'aac');
    assert.equal(outProbe.audioSampleRate, 48000);
    assert.equal(outProbe.audioChannels, 'stereo');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-fidelity-'));
    try {
      const srcPath = path.join(dir, 'src.mp4');
      const outPath = path.join(dir, 'out.mp4');
      fs.writeFileSync(srcPath, sourceMp4);
      fs.writeFileSync(outPath, prepared.bytes!);

      const outFramesRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', outPath,
        '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'
      ], { encoding: 'utf8' });
      assert.equal(outFramesRes.status, 0, outFramesRes.stderr);
      const outBounds = parseFramecrcVideoBounds(outFramesRes.stdout);
      assert.ok(outBounds);
      assert.equal(outBounds!.frameCount, 120);
      assert.equal(outBounds!.frameCount % 8, 0);

      // Compare the 120 output frames directly against the source's final 120 frames (frames 24..144).
      const psnrRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-i', outPath, '-i', srcPath,
        '-filter_complex', '[1:V:0]trim=start_frame=24:end_frame=144,setpts=PTS-STARTPTS[ref];[0:V:0][ref]psnr',
        '-f', 'null', '-'
      ], { encoding: 'utf8' });
      assert.equal(psnrRes.status, 0, psnrRes.stderr);
      const avgMatch = psnrRes.stderr.match(/PSNR\b[^\n]*\baverage:([0-9.]+|inf)\b/);
      assert.ok(avgMatch, `expected PSNR average in stderr: ${psnrRes.stderr}`);
      const avgPsnr = avgMatch![1] === 'inf' ? Number.POSITIVE_INFINITY : Number(avgMatch![1]);
      assert.ok(avgPsnr >= 50, `expected visually lossless PSNR >= 50 dB (CRF 12), got ${avgPsnr} dB`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aligns non-multiple-of-8 clips in tail_5s mode to whole 8-frame groups while keeping the final frame intact', async () => {
    // 4.5s (108 frames = 2.5s red + 2.0s blue) should align to 104 frames (13 * 8) ending on blue.
    const clip45s = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=1280x720:r=24:d=2.5',
      '-f', 'lavfi', '-i', 'color=c=blue:s=1280x720:r=24:d=2.0',
      '-f', 'lavfi', '-i', 'sine=f=440:d=4.5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-map', '2:a',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'
    ], 'mp4');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: clip45s,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepared.normalized, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-align8-'));
    try {
      const outPath = path.join(dir, 'out.mp4');
      fs.writeFileSync(outPath, prepared.bytes!);
      const framesRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', outPath,
        '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'
      ], { encoding: 'utf8' });
      assert.equal(framesRes.status, 0, framesRes.stderr);
      const bounds = parseFramecrcVideoBounds(framesRes.stdout);
      assert.ok(bounds);
      assert.equal(bounds!.frameCount, 104);
      assert.equal(bounds!.frameCount % 8, 0);

      const rgbRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-loglevel', 'error', '-sseof', '-0.1', '-i', outPath,
        '-vframes', '1', '-vf', 'scale=16:9', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
      ]);
      assert.equal(rgbRes.status, 0, rgbRes.stderr?.toString());
      const [r, g, b] = [rgbRes.stdout[0], rgbRes.stdout[1], rgbRes.stdout[2]];
      assert.ok(b > 200 && r < 40 && g < 40, `expected blue final frame after 8-frame alignment, got RGB(${r},${g},${b})`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // 6s video with only 0.5s of leading audio must still trim cleanly to an exact 120-frame tail.
    const shortAudioTail = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=24:d=6',
      '-f', 'lavfi', '-i', 'sine=f=440:d=0.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');
    const prepShortAudio = await preprocessor.prepareExtensionSourceVideo({
      bytes: shortAudioTail,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepShortAudio.normalized, true);
    const shortAudioFrames = spawnSync(ffmpegBinary!, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
      '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'
    ], { input: prepShortAudio.bytes!, encoding: 'utf8' });
    assert.equal(shortAudioFrames.status, 0, shortAudioFrames.stderr);
    const shortAudioBounds = parseFramecrcVideoBounds(shortAudioFrames.stdout);
    assert.ok(shortAudioBounds);
    assert.equal(shortAudioBounds!.frameCount, 120);
  });

  it('normalizes full-range (yuvj420p/pc and yuv420p/pc) clips to TV-range yuv420p without contrast washout and enables subsequent pass-through', async () => {
    const samplePixelRgb = (mp4Bytes: Buffer, x: number, y: number): [number, number, number] => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-pc-'));
      try {
        const p = path.join(dir, 'clip.mp4');
        fs.writeFileSync(p, mp4Bytes);
        const res = spawnSync(ffmpegBinary!, [
          '-nostdin', '-loglevel', 'error', '-i', p,
          '-vframes', '1', '-vf', `crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
        ]);
        assert.equal(res.status, 0, res.stderr?.toString());
        return [res.stdout[0], res.stdout[1], res.stdout[2]];
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    // Split-frame black (left) + white (right) encoded as full-range yuvj420p(pc, bt709).
    const fullRangeJpeg = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=black:s=640x720:r=24:d=5',
      '-f', 'lavfi', '-i', 'color=c=white:s=640x720:r=24:d=5',
      '-filter_complex', '[0:v][1:v]hstack=inputs=2[v]',
      '-map', '[v]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuvj420p',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'pc'
    ], 'mp4');

    const gen1 = await preprocessor.prepareExtensionSourceVideo({
      bytes: fullRangeJpeg,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(gen1.normalized, true);
    const gen1Probe = await probe(gen1.bytes!, 'mp4');
    assert.equal(gen1Probe.pixFmt, 'yuv420p');
    assert.equal(gen1Probe.colorRange, 'tv');
    assert.equal(gen1Probe.colorSpace, 'bt709');
    const [bR, bG, bB] = samplePixelRgb(gen1.bytes!, 100, 360);
    const [wR, wG, wB] = samplePixelRgb(gen1.bytes!, 900, 360);
    assert.ok(bR <= 8 && bG <= 8 && bB <= 8, `expected true black without TV/PC washout, got RGB(${bR},${bG},${bB})`);
    assert.ok(wR >= 245 && wG >= 245 && wB >= 245, `expected true white without TV/PC washout, got RGB(${wR},${wG},${wB})`);

    // Subsequent full_video hop must pass through without re-encoding.
    const gen2PassThrough = await preprocessor.prepareExtensionSourceVideo({
      bytes: gen1.bytes!,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(gen2PassThrough.normalized, false);

    // Full-range yuv420p(pc, bt709) (not yuvj420p) must also normalize to tv range without washout.
    const fullRangeYuv420p = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=24:d=5',
      '-vf', 'scale=out_range=full',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'pc'
    ], 'mp4');
    const normPc = await preprocessor.prepareExtensionSourceVideo({
      bytes: fullRangeYuv420p,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(normPc.normalized, true);
    const normPcProbe = await probe(normPc.bytes!, 'mp4');
    assert.equal(normPcProbe.pixFmt, 'yuv420p');
    assert.equal(normPcProbe.colorRange, 'tv');
    const [pcR, pcG, pcB] = samplePixelRgb(normPc.bytes!, 100, 360);
    assert.ok(pcR <= 8 && pcG <= 8 && pcB <= 8, `expected true black for yuv420p(pc), got RGB(${pcR},${pcG},${pcB})`);
  });

  it('converts RGB/GBR (libx264rgb) sources to valid BT.709 limited-range yuv420p without stamping invalid gbr matrix', async () => {
    const rgbSource = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=640x480:r=24:d=5',
      '-c:v', 'libx264rgb', '-preset', 'ultrafast', '-pix_fmt', 'gbrp',
      '-colorspace', 'rgb', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'pc'
    ], 'mp4');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: rgbSource,
      sourceMode: 'full_video',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepared.normalized, true);
    const outProbe = await probe(prepared.bytes!, 'mp4');
    assert.equal(outProbe.width, 1280);
    assert.equal(outProbe.height, 720);
    assert.equal(outProbe.pixFmt, 'yuv420p');
    assert.equal(outProbe.colorRange, 'tv');
    assert.equal(outProbe.colorSpace, 'bt709');
    assert.equal(outProbe.colorPrimaries, 'bt709');
    assert.equal(outProbe.colorTrc, 'bt709');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-gbr-'));
    try {
      const p = path.join(dir, 'out.mp4');
      fs.writeFileSync(p, prepared.bytes!);
      const sampleAt = (x: number, y: number): [number, number, number] => {
        const res = spawnSync(ffmpegBinary!, [
          '-nostdin', '-loglevel', 'error', '-i', p,
          '-vframes', '1', '-vf', `crop=2:2:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
        ]);
        assert.equal(res.status, 0, res.stderr?.toString());
        return [res.stdout[0], res.stdout[1], res.stdout[2]];
      };
      const [barR, barG, barB] = sampleAt(10, 10);
      const [cR, cG, cB] = sampleAt(640, 360);
      assert.ok(barR <= 8 && barG <= 8 && barB <= 8, `expected legal black pillarbox bar, got RGB(${barR},${barG},${barB})`);
      assert.ok(cR >= 220 && cG <= 30 && cB <= 30, `expected accurate red after GBR->BT.709 conversion, got RGB(${cR},${cG},${cB})`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves delayed audio synchronization when trimming tails in tail_5s mode', async () => {
    // 6s video with 3s of 440Hz tone starting at t=3.0s; tail_5s ([1.0s, 6.0s]) must keep
    // 0..2.0s silent and place the tone at 2.0..5.0s (not shifted early to 0..3.0s).
    const delayedAudioMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=6',
      '-f', 'lavfi', '-i', 'sine=f=440:d=3',
      '-filter_complex', '[1:a]asetpts=PTS+3/TB[a]',
      '-map', '0:v', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
    ], 'mp4');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: delayedAudioMp4,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepared.normalized, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-delaudio-'));
    try {
      const p = path.join(dir, 'out.mp4');
      fs.writeFileSync(p, prepared.bytes!);
      const meanVolume = (ss: string, dur: string): number => {
        const res = spawnSync(ffmpegBinary!, [
          '-nostdin', '-hide_banner', '-ss', ss, '-t', dur, '-i', p,
          '-af', 'volumedetect', '-f', 'null', '-'
        ], { encoding: 'utf8' });
        assert.equal(res.status, 0, res.stderr);
        const match = res.stderr.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
        assert.ok(match, `expected mean_volume in volumedetect output: ${res.stderr}`);
        return Number(match![1]);
      };
      const leadingDb = meanVolume('0', '1.5');
      const trailingDb = meanVolume('2.5', '2.0');
      assert.ok(leadingDb <= -60, `expected silence during 0..1.5s, got ${leadingDb} dB`);
      assert.ok(trailingDb >= -35, `expected audible tone during 2.5..4.5s, got ${trailingDb} dB`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-trims VFR streams via the frameMismatch fallback to keep exact 8-frame alignment through the final frame', async () => {
    // MKV probes as 24fps/24tbr with 144 packets, while a 0.5s timestamp gap on the final blue
    // frame expands to 156 frames after fps=24; pass 1 emits 132 frames (off 8-frame alignment),
    // triggering the measured re-trim fallback to exact 120 frames ending on blue.
    const vfrMkv = synthMedia([
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=3',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=3',
      '-filter_complex', "[0:v][1:v]concat=n=2:v=1:a=0,setpts='if(gte(N,143),PTS+0.5/TB,PTS)'[v]",
      '-map', '[v]', '-fps_mode', 'passthrough',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'
    ], 'mkv');

    const prepared = await preprocessor.prepareExtensionSourceVideo({
      bytes: vfrMkv,
      sourceMode: 'tail_5s',
      targetRatio: '16:9',
      spec: museSpec,
      modelName: museModel.displayName
    });
    assert.equal(prepared.normalized, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lucidio-test-vfr-'));
    try {
      const p = path.join(dir, 'out.mp4');
      fs.writeFileSync(p, prepared.bytes!);
      const framesRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', p,
        '-map', '0:V:0', '-c', 'copy', '-f', 'framecrc', '-'
      ], { encoding: 'utf8' });
      assert.equal(framesRes.status, 0, framesRes.stderr);
      const bounds = parseFramecrcVideoBounds(framesRes.stdout);
      assert.ok(bounds);
      assert.equal(bounds!.frameCount, 120);
      assert.equal(bounds!.frameCount % 8, 0);

      const rgbRes = spawnSync(ffmpegBinary!, [
        '-nostdin', '-loglevel', 'error', '-sseof', '-0.1', '-i', p,
        '-vframes', '1', '-vf', 'scale=16:9', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
      ]);
      assert.equal(rgbRes.status, 0, rgbRes.stderr?.toString());
      const [r, g, b] = [rgbRes.stdout[0], rgbRes.stdout[1], rgbRes.stdout[2]];
      assert.ok(b > 200 && r < 40 && g < 40, `expected blue final frame after VFR re-trim, got RGB(${r},${g},${b})`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts an active ffmpeg run cleanly when AbortSignal fires', async () => {
    const sourceMp4 = synthMedia([
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=24:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'
    ], 'mp4');
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled by test')), 25);
    await assert.rejects(
      preprocessor.prepareExtensionSourceVideo({
        bytes: sourceMp4,
        sourceMode: 'tail_5s',
        targetRatio: '16:9',
        spec: museSpec,
        modelName: museModel.displayName,
        signal: controller.signal
      }),
      /cancelled/i
    );
  });
});
