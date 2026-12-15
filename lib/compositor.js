import jpeg from 'jpeg-js';
import { computePcm16Rms } from './kaomoji.js';

const CAMERA_ACTIVE_TIMEOUT_MS = 2500;
const SPEAKING_RMS_THRESHOLD = 0.025;

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Scales and converts a VideoFrame (YUV420P, RGB24, or ARGB32) directly into
 * a rectangular region of an RGBA destination buffer.
 */
function blitFrameToRgba(frame, dstRgba, dstW, rx, ry, rw, rh, borderRgba = null) {
  const { data: src, width: inW, height: inH, format = 'YUV420P' } = frame;
  const ySize = inW * inH;
  const uvW = inW >> 1;
  const uvSize = uvW * (inH >> 1);

  for (let dy = 0; dy < rh; dy++) {
    const sy = Math.min(inH - 1, Math.floor((dy * inH) / rh));
    const dstRow = (ry + dy) * dstW;
    const isBorderY = borderRgba && (dy < 3 || dy >= rh - 3);

    for (let dx = 0; dx < rw; dx++) {
      const dstIdx = (dstRow + rx + dx) * 4;

      if (isBorderY || (borderRgba && (dx < 3 || dx >= rw - 3))) {
        dstRgba[dstIdx] = borderRgba[0];
        dstRgba[dstIdx + 1] = borderRgba[1];
        dstRgba[dstIdx + 2] = borderRgba[2];
        dstRgba[dstIdx + 3] = 255;
        continue;
      }

      const sx = Math.min(inW - 1, Math.floor((dx * inW) / rw));
      let r, g, b;

      if (format === 'YUV420P') {
        const yVal = src[sy * inW + sx];
        const uvIdx = (sy >> 1) * uvW + (sx >> 1);
        const uVal = src[ySize + uvIdx] - 128;
        const vVal = src[ySize + uvSize + uvIdx] - 128;

        const c = yVal - 16;
        r = clampByte((298 * c + 409 * vVal + 128) >> 8);
        g = clampByte((298 * c - 100 * uVal - 208 * vVal + 128) >> 8);
        b = clampByte((298 * c + 516 * uVal + 128) >> 8);
      } else {
        const isArgb = format === 'ARGB32';
        const bpp = isArgb ? 4 : 3;
        const idx = (sy * inW + sx) * bpp + (isArgb ? 1 : 0);
        r = src[idx];
        g = src[idx + 1];
        b = src[idx + 2];
      }

      dstRgba[dstIdx] = r;
      dstRgba[dstIdx + 1] = g;
      dstRgba[dstIdx + 2] = b;
      dstRgba[dstIdx + 3] = 255;
    }
  }
}

/**
 * Encodes a single VideoFrame to JPEG (used for per-voter Decisions API snapshots).
 */
export function encodeSingleFrameJpeg(frame, outW = 320, outH = 240, quality = 70) {
  if (!frame) return null;
  const rgba = Buffer.alloc(outW * outH * 4);
  blitFrameToRgba(frame, rgba, outW, 0, 0, outW, outH);
  return jpeg.encode({ data: rgba, width: outW, height: outH }, quality).data;
}

/**
 * Manages all human participant streams for smart active-speaker & screenshare compositing.
 */
export function createStreamCompositor() {
  // streamId -> { streamId, connectionId, name, isScreenShare, lastFrame, lastFrameAt, lastSpokeAt, rms }
  const streams = new Map();

  function addStream({ streamId, connectionId, name = 'Participant', isScreenShare = false }) {
    streams.set(streamId, {
      streamId,
      connectionId,
      name,
      isScreenShare,
      lastFrame: null,
      lastFrameAt: 0,
      lastSpokeAt: Date.now(),
      rms: 0,
    });
  }

  function removeStream(streamId) {
    streams.delete(streamId);
  }

  function updateVideoFrame(streamId, frame) {
    const entry = streams.get(streamId);
    if (!entry) return;
    // Copy native callback buffer immediately so it remains valid after callback returns
    entry.lastFrame = {
      data: Buffer.from(frame.data),
      width: frame.width,
      height: frame.height,
      format: frame.format || 'YUV420P',
    };
    entry.lastFrameAt = Date.now();
  }

  function updateAudioActivity(streamId, pcmBuffer) {
    const entry = streams.get(streamId);
    if (!entry) return;

    const rms = computePcm16Rms(pcmBuffer);
    entry.rms = entry.rms * 0.7 + rms * 0.3;

    if (rms > SPEAKING_RMS_THRESHOLD) {
      entry.lastSpokeAt = Date.now();
    }
  }

  function getStreamSnapshotJpeg(streamId, outW = 320, outH = 240, quality = 72) {
    const entry = streams.get(streamId);
    if (!entry || !entry.lastFrame) return null;
    if (Date.now() - entry.lastFrameAt > CAMERA_ACTIVE_TIMEOUT_MS) return null;
    return encodeSingleFrameJpeg(entry.lastFrame, outW, outH, quality);
  }

  function getActiveHumanParticipants() {
    // Deduplicate by connectionId (in case a user also shares their screen)
    const byConn = new Map();
    for (const s of streams.values()) {
      if (s.isScreenShare) continue;
      if (!byConn.has(s.connectionId)) {
        byConn.set(s.connectionId, {
          streamId: s.streamId,
          connectionId: s.connectionId,
          name: s.name,
        });
      }
    }
    return [...byConn.values()];
  }

  /**
   * Produces a smart composited JPEG for Gemini Live (640x480) or Decisions API (320x240):
   * - Skips any participant with their camera off
   * - Prioritizes screenshare in main pane if present
   * - Spotlights the active/latest speaker and includes up to the 4 most recent speakers
   */
  function buildCompositeJpeg(outW = 640, outH = 480, quality = 75) {
    const now = Date.now();
    const activeVideoStreams = [...streams.values()].filter(
      (s) => s.lastFrame && now - s.lastFrameAt <= CAMERA_ACTIVE_TIMEOUT_MS
    );

    if (activeVideoStreams.length === 0) return null;

    const screenShare = activeVideoStreams.find((s) => s.isScreenShare);
    const cameras = activeVideoStreams
      .filter((s) => !s.isScreenShare)
      .sort((a, b) => b.lastSpokeAt - a.lastSpokeAt);

    const rgba = Buffer.alloc(outW * outH * 4);
    const activeBorder = [0, 255, 136]; // Green border for spotlight speaker
    const screenBorder = [0, 200, 255]; // Cyan border for screenshare

    if (screenShare) {
      const topCams = cameras.slice(0, 3);
      if (topCams.length === 0) {
        blitFrameToRgba(screenShare.lastFrame, rgba, outW, 0, 0, outW, outH, screenBorder);
      } else {
        const mainW = Math.floor(outW * 0.7);
        const sideW = outW - mainW;
        const tileH = Math.floor(outH / topCams.length);

        blitFrameToRgba(screenShare.lastFrame, rgba, outW, 0, 0, mainW, outH, screenBorder);
        topCams.forEach((cam, idx) => {
          const isSpeaker = idx === 0 && now - cam.lastSpokeAt < 3000;
          blitFrameToRgba(
            cam.lastFrame,
            rgba,
            outW,
            mainW,
            idx * tileH,
            sideW,
            tileH,
            isSpeaker ? activeBorder : null
          );
        });
      }
    } else if (cameras.length === 1) {
      blitFrameToRgba(cameras[0].lastFrame, rgba, outW, 0, 0, outW, outH);
    } else {
      // Spotlight the most recent/active speaker on the left, stack up to 3 other recent speakers on the right
      const topFour = cameras.slice(0, 4);
      const spotlight = topFour[0];
      const others = topFour.slice(1);

      const mainW = Math.floor(outW * 0.65);
      const sideW = outW - mainW;
      const tileH = Math.floor(outH / others.length);

      blitFrameToRgba(spotlight.lastFrame, rgba, outW, 0, 0, mainW, outH, activeBorder);
      others.forEach((cam, idx) => {
        blitFrameToRgba(cam.lastFrame, rgba, outW, mainW, idx * tileH, sideW, tileH);
      });
    }

    return jpeg.encode({ data: rgba, width: outW, height: outH }, quality).data;
  }

  return {
    addStream,
    removeStream,
    updateVideoFrame,
    updateAudioActivity,
    getStreamSnapshotJpeg,
    getActiveHumanParticipants,
    buildCompositeJpeg,
  };
}