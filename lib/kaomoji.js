// 5x7 bitmap font for rendering Kaomoji expressions and status text directly into YUV420P frames
const FONT_5X7 = {
  ' ': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
  '(': [0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010],
  ')': [0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000],
  '[': [0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110],
  ']': [0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110],
  '-': [0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000],
  '_': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111],
  '^': [0b00100, 0b01010, 0b10001, 0b00000, 0b00000, 0b00000, 0b00000],
  '.': [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00110, 0b00110],
  ':': [0b00000, 0b00110, 0b00110, 0b00000, 0b00110, 0b00110, 0b00000],
  '!': [0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100],
  '?': [0b01110, 0b10001, 0b00001, 0b00110, 0b00100, 0b00000, 0b00100],
  '/': [0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000],
  '\\': [0b10000, 0b01000, 0b01000, 0b00100, 0b00010, 0b00010, 0b00001],
  '*': [0b00000, 0b10101, 0b01110, 0b11111, 0b01110, 0b10101, 0b00000],
  '~': [0b00000, 0b00000, 0b01001, 0b10110, 0b00000, 0b00000, 0b00000],
  '=': [0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000],
  '>': [0b10000, 0b01000, 0b00100, 0b00010, 0b00100, 0b01000, 0b10000],
  '<': [0b00010, 0b00100, 0b01000, 0b10000, 0b01000, 0b00100, 0b00010],
  '"': [0b01010, 0b01010, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
  '\'': [0b00100, 0b00100, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000],
  'o': [0b00000, 0b00000, 0b01110, 0b10001, 0b10001, 0b10001, 0b01110],
  'w': [0b00000, 0b00000, 0b10001, 0b10001, 0b10101, 0b10101, 0b01010],
  'z': [0b00000, 0b00000, 0b11111, 0b00010, 0b00100, 0b01000, 0b11111],
  '0': [0b01110, 0b10011, 0b10101, 0b10101, 0b11001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110],
  A: [0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  B: [0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110],
  C: [0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110],
  D: [0b11100, 0b10010, 0b10001, 0b10001, 0b10001, 0b10010, 0b11100],
  E: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111],
  F: [0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000],
  G: [0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01110],
  H: [0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001],
  I: [0b01110, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  J: [0b00111, 0b00010, 0b00010, 0b00010, 0b10010, 0b10010, 0b01100],
  K: [0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001],
  L: [0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111],
  M: [0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001],
  N: [0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001],
  O: [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  P: [0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000],
  Q: [0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101],
  R: [0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001],
  S: [0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110],
  T: [0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100],
  U: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  V: [0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100],
  W: [0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001],
  X: [0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001],
  Y: [0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100],
  Z: [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111],
};

// YUV color palettes for each Kaomoji state
const STATE_THEMES = {
  SLEEPING:    { bgY: 20, bgU: 136, bgV: 124, fgY: 165, fgU: 175, fgV: 112 }, // Cool slate blue
  LISTENING:   { bgY: 18, bgU: 124, bgV: 120, fgY: 215, fgU: 78,  fgV: 56  }, // Phosphor emerald
  SPEAKING:    { bgY: 18, bgU: 132, bgV: 118, fgY: 225, fgU: 165, fgV: 55  }, // Bright cyan-teal
  RESEARCHING: { bgY: 22, bgU: 118, bgV: 134, fgY: 220, fgU: 48,  fgV: 175 }, // Warm amber-gold
  POLLING:     { bgY: 20, bgU: 138, bgV: 136, fgY: 215, fgU: 195, fgV: 185 }, // Electric violet
};

export function createKaomojiRenderer(width = 640, height = 480) {
  const ySize = width * height;
  const uvW = width >> 1;
  const uvH = height >> 1;
  const uvSize = uvW * uvH;
  const uOffset = ySize;
  const vOffset = ySize + uvSize;
  const frameBytes = ySize + uvSize * 2;

  let tick = 0;

  function fillRect(buf, rx, ry, rw, rh, yVal, uVal, vVal) {
    const x0 = Math.max(0, Math.floor(rx));
    const y0 = Math.max(0, Math.floor(ry));
    const x1 = Math.min(width, Math.floor(rx + rw));
    const y1 = Math.min(height, Math.floor(ry + rh));

    for (let py = y0; py < y1; py++) {
      const yRow = py * width;
      const uvRow = (py >> 1) * uvW;
      for (let px = x0; px < x1; px++) {
        buf[yRow + px] = yVal;
        const uvIdx = uvRow + (px >> 1);
        buf[uOffset + uvIdx] = uVal;
        buf[vOffset + uvIdx] = vVal;
      }
    }
  }

  function drawTextCentered(buf, text, centerY, scale, yVal, uVal, vVal) {
    const chars = [...text];
    const charW = 6 * scale;
    const totalW = chars.length * charW - scale;
    let startX = Math.floor((width - totalW) / 2);
    const startY = Math.floor(centerY - (7 * scale) / 2);

    for (const ch of chars) {
      const glyph = FONT_5X7[ch] || FONT_5X7[ch.toUpperCase()] || FONT_5X7[' '];
      for (let gy = 0; gy < 7; gy++) {
        const rowBits = glyph[gy];
        if (!rowBits) continue;
        for (let gx = 0; gx < 5; gx++) {
          if (rowBits & (1 << (4 - gx))) {
            fillRect(buf, startX + gx * scale, startY + gy * scale, scale, scale, yVal, uVal, vVal);
          }
        }
      }
      startX += charW;
    }
  }

  /**
   * Renders a single YUV420P frame for the current agent state.
   * @param {{ state: string, label?: string, wakeWord?: string, audioLevel?: number }} opts
   */
  function renderFrame({ state = 'SLEEPING', label = '', wakeWord = 'Hey Vonny', audioLevel = 0 }) {
    tick++;
    const theme = STATE_THEMES[state] || STATE_THEMES.SLEEPING;
    const buf = Buffer.allocUnsafe(frameBytes);

    buf.fill(theme.bgY, 0, ySize);
    buf.fill(theme.bgU, uOffset, vOffset);
    buf.fill(theme.bgV, vOffset);

    // Subtle CRT frame border
    fillRect(buf, 16, 16, width - 32, 3, theme.fgY >> 1, theme.fgU, theme.fgV);
    fillRect(buf, 16, height - 19, width - 32, 3, theme.fgY >> 1, theme.fgU, theme.fgV);
    fillRect(buf, 16, 16, 3, height - 32, theme.fgY >> 1, theme.fgU, theme.fgV);
    fillRect(buf, width - 19, 16, 3, height - 32, theme.fgY >> 1, theme.fgU, theme.fgV);

    // Pick animated Kaomoji expression
    let face = '( - _ - )';
    let subline = label;

    if (state === 'SLEEPING') {
      const zStep = Math.floor(tick / 12) % 3;
      const zzz = ['z', 'zZ', 'zZZ'][zStep];
      face = `( - _ - ) ${zzz}`;
      subline = subline || `SAY "${wakeWord.toUpperCase()}" OR WAVE`;
    } else if (state === 'LISTENING') {
      const blinking = tick % 45 >= 42;
      face = blinking ? '( - _ - )' : '( o _ o )';
      subline = subline || 'LISTENING TO ROOM...';
    } else if (state === 'SPEAKING') {
      if (audioLevel > 0.35) {
        face = '( ^ O ^ )';
      } else if (audioLevel > 0.1) {
        face = '( ^ o ^ )';
      } else {
        face = '( ^ _ ^ )';
      }
      subline = subline || 'SPEAKING';
    } else if (state === 'RESEARCHING') {
      const dots = ['.', '..', '...'][Math.floor(tick / 8) % 3];
      const lookRight = Math.floor(tick / 15) % 2 === 0;
      face = lookRight ? '( [>]_[>] )' : '( [<]_[<] )';
      subline = (subline || 'RESEARCHING (MIC PAUSED)') + ` ${dots}`;
    } else if (state === 'POLLING') {
      const pulse = Math.floor(tick / 10) % 2 === 0;
      face = pulse ? '( ^ _ ^ )/' : '\\( ^ _ ^ )';
      subline = subline || 'POLL IN PROGRESS';
    }

    // Header badge
    drawTextCentered(buf, `VONNY // ${state}`, 56, 2, theme.fgY, theme.fgU, theme.fgV);

    // Main Kaomoji face
    drawTextCentered(buf, face, 215, 7, theme.fgY, theme.fgU, theme.fgV);

    // Status subline
    const trimmedSub = subline.slice(0, 36);
    drawTextCentered(buf, trimmedSub, 340, 2, theme.fgY, theme.fgU, theme.fgV);

    // Audio level meter bar when active
    if (state === 'SPEAKING' || state === 'LISTENING') {
      const barMaxW = 280;
      const clamped = Math.max(0.05, Math.min(1, audioLevel));
      const barW = Math.floor(barMaxW * clamped);
      const barX = Math.floor((width - barW) / 2);
      fillRect(buf, barX, 395, barW, 12, theme.fgY, theme.fgU, theme.fgV);
    }

    return buf;
  }

  return { renderFrame };
}

/**
 * Computes normalized RMS amplitude (0..1) for a 16-bit signed LE PCM buffer.
 */
export function computePcm16Rms(buf) {
  const sampleCount = buf.byteLength >> 1;
  if (sampleCount === 0) return 0;

  let sumSq = 0;
  for (let i = 0; i < buf.byteLength - 1; i += 2) {
    const s = buf.readInt16LE(i) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Applies a retro robot ring-modulation + subtle bitcrush effect to 16-bit LE PCM audio.
 */
export function applyRobotVoice(pcmBuffer, sampleRate = 24000, phaseRef = { phase: 0 }) {
  const out = Buffer.allocUnsafe(pcmBuffer.byteLength);
  const carrierHz = 85;
  const phaseStep = (2 * Math.PI * carrierHz) / sampleRate;

  for (let i = 0; i < pcmBuffer.byteLength - 1; i += 2) {
    const raw = pcmBuffer.readInt16LE(i);
    // Blend 65% ring-modulated + 35% dry so speech stays crisp and intelligible
    const mod = raw * Math.sin(phaseRef.phase);
    const mixed = Math.round(raw * 0.35 + mod * 0.65);
    const clamped = Math.max(-32768, Math.min(32767, mixed));
    out.writeInt16LE(clamped, i);

    phaseRef.phase += phaseStep;
    if (phaseRef.phase >= 2 * Math.PI) phaseRef.phase -= 2 * Math.PI;
  }

  return out;
}

/**
 * Wraps raw 16-bit signed LE PCM data in a standard 44-byte RIFF/WAV header
 * so it can be sent directly as `audio/wav` to the Gemini Decisions API.
 */
export function pcm16ToWav(pcmBuffer, sampleRate = 16000, channels = 1) {
  const header = Buffer.alloc(44);
  const dataSize = pcmBuffer.byteLength;
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);        // PCM chunk size
  header.writeUInt16LE(1, 20);         // Linear PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);        // Bits per sample
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}