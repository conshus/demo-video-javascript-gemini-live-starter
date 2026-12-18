import crypto from 'crypto';
import { VonageVideoClient } from '@vonage/video-connector';
import {
  createKaomojiRenderer,
  computePcm16Rms,
  applyRobotVoice,
  pcm16ToWav,
} from './lib/kaomoji.js';
import { createStreamCompositor } from './lib/compositor.js';
import {
  checkWakeGate,
  classifyDuplexSidecarIntent,
  extractSidecarToolCalls,
  classifyPollVote,
  runDeepResearch,
  createLiveAgentSession,
} from './lib/gemini.js';
import {
  getBoardSnapshot,
  getOpenTasks,
  isTimerRunning,
  addBoardItem,
  toggleOrCompleteItem,
  startBoardTimer,
  stopBoardTimer,
  createBoardPoll,
  setPollCurrentVoter,
  recordPollVote,
  closeBoardPoll,
  getSessionWebMcpTools,
} from './lib/board-store.js';

// Per @vonage/video-connector index.d.ts: only one VonageVideoClient instance per process.
const client = new VonageVideoClient();

const VIDEO_W = 640;
const VIDEO_H = 480;
const VIDEO_FPS = 15;
const IN_SAMPLE_RATE = 16000;
const OUT_SAMPLE_RATE = 24000;
const CHANNELS = 1;

// 100 ms of 16 kHz, 16-bit mono PCM (continuous keepalive chunk size for Live Interactions WS)
const LIVE_AUDIO_CHUNK_MS = 100;
const LIVE_AUDIO_CATCHUP_MS = 20;
const LIVE_AUDIO_CHUNK_BYTES = (IN_SAMPLE_RATE * 2 * LIVE_AUDIO_CHUNK_MS) / 1000; // 3200 bytes
const MAX_PREROLL_BYTES = IN_SAMPLE_RATE * 2 * 3; // 3.0s rolling pre-roll buffer (96,000 bytes)
const MAX_LIVE_QUEUE_BYTES = IN_SAMPLE_RATE * 2 * 6; // 6.0s cap during pre-roll catch-up
const SILENCE_100MS_CHUNK = Buffer.alloc(LIVE_AUDIO_CHUNK_BYTES);

// System 1 wake-gate timings (3-frame rolling burst every 2s catches normal-speed waves)
const WAKE_POLL_INTERVAL_MS = 2000;
const WAKE_FRAME_SAMPLE_MS = 650;
const WAKE_AUDIO_RMS_THRESHOLD = 0.018;

// Per-participant active speaker tracking window
const SPEAKER_AUDIO_RMS_THRESHOLD = 0.015;
const SPEAKER_ENERGY_WINDOW_MS = 5000;
const SPEAKER_FALLBACK_WINDOW_MS = 20_000;

// Server-side Rolling Captions & Duplex sidecar timings
const CAPTION_EMIT_THROTTLE_MS = 150;
const SIDECAR_DEBOUNCE_MS = 750;

const SILENCE_SLEEP_MS = 20_000;
const DUPLEX_SPEECH_RMS_THRESHOLD = 0.015;
const POLL_TURN_DURATION_MS = 5500;

const VALID_MODEL_PREFS = ['auto', 'gemini-live-duplex-1', 'gemini-live-1'];

let active = null;
let signalSender = null;

export function setSignalSender(fn) {
  signalSender = fn;
}

async function emitSignal(sessionId, type, payload) {
  if (!signalSender) return;
  try {
    await signalSender(sessionId, type, payload);
  } catch (err) {
    console.error(`[Connector] Failed to send signal "${type}":`, err.message);
  }
}

function parseConnectionMeta(rawData) {
  if (!rawData) return { name: 'Participant', role: 'publisher' };
  try {
    return JSON.parse(rawData);
  } catch {
    return { name: String(rawData), role: 'publisher' };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Records rolling 100ms audio energy buckets per human subscriber stream
 * so Vonny knows which participant (`streamId`, `connectionId`, `name`) made a request.
 */
function recordSpeakerActivity(ctx, { streamId, connectionId, name, rms }) {
  if (rms < SPEAKER_AUDIO_RMS_THRESHOLD) return;
  const now = Date.now();

  let entry = ctx.speakerStats.get(streamId);
  if (!entry) {
    entry = { streamId, connectionId, name, lastSpokeAt: now, buckets: [] };
    ctx.speakerStats.set(streamId, entry);
  }

  if (name) entry.name = name;
  entry.connectionId = connectionId;
  entry.lastSpokeAt = now;

  const lastBucket = entry.buckets[entry.buckets.length - 1];
  if (lastBucket && now - lastBucket.ts < 100) {
    lastBucket.energy += rms;
  } else {
    entry.buckets.push({ ts: now, energy: rms });
  }

  const cutoff = now - SPEAKER_ENERGY_WINDOW_MS;
  while (entry.buckets.length > 0 && entry.buckets[0].ts < cutoff) {
    entry.buckets.shift();
  }
}

/**
 * Returns `{ streamId, connectionId, name }` for the human participant who most recently/prominently spoke.
 */
function getActiveSpeaker(ctx) {
  if (!ctx) return null;
  const now = Date.now();
  const energyCutoff = now - SPEAKER_ENERGY_WINDOW_MS;

  let bestByEnergy = null;
  let bestScore = 0;

  let bestByRecency = null;
  let newestTs = 0;

  for (const [streamId, entry] of ctx.speakerStats.entries()) {
    if (!ctx.subscribedStreams.has(streamId)) continue;
    if (ctx.screenShareIds.has(streamId)) continue;

    let energy = 0;
    for (const b of entry.buckets) {
      if (b.ts >= energyCutoff) {
        energy += b.energy;
      }
    }

    if (energy > bestScore) {
      bestScore = energy;
      bestByEnergy = entry;
    }

    if (now - entry.lastSpokeAt <= SPEAKER_FALLBACK_WINDOW_MS && entry.lastSpokeAt > newestTs) {
      newestTs = entry.lastSpokeAt;
      bestByRecency = entry;
    }
  }

  const winner = bestByEnergy || bestByRecency;
  if (winner) {
    return {
      streamId: winner.streamId,
      connectionId: winner.connectionId,
      name: winner.name,
    };
  }

  // Fallback: if only one human camera stream is in the room, attribute to them
  const humanCameras = Array.from(ctx.streamMeta.values()).filter((m) => !m.isScreenShare);
  if (humanCameras.length === 1) {
    const solo = humanCameras[0];
    return {
      streamId: solo.streamId,
      connectionId: solo.connectionId,
      name: solo.name,
    };
  }

  return null;
}

/**
 * Resolves the exact stream/owner that should be captured for `capture_board_photo`:
 * - `target === 'camera'` -> requester's own camera stream
 * - `target === 'screenshare'` -> active screenshare (preferring requester's if they are sharing)
 * - `target === 'auto'` -> requester's camera when no screenshare is active (or when caption asks for camera/self),
 *   otherwise the active screenshare.
 */
function resolvePhotoCaptureTarget(ctx, args = {}, requestedBy = null) {
  const targetPref = String(args.target || 'auto').toLowerCase();
  const caption = String(args.caption || '');
  const wantsSelfCamera = /\b(me|my|selfie|camera|webcam|face|holding)\b/i.test(caption);

  const allMeta = Array.from(ctx.streamMeta.values()).filter((m) =>
    ctx.subscribedStreams.has(m.streamId)
  );
  const screenshares = allMeta.filter((m) => m.isScreenShare);
  const cameras = allMeta.filter((m) => !m.isScreenShare);

  const requesterCamera = requestedBy
    ? cameras.find((c) => c.streamId === requestedBy.streamId) ||
      cameras.find((c) => c.connectionId === requestedBy.connectionId) ||
      null
    : null;

  const requesterScreen = requestedBy
    ? screenshares.find((s) => s.connectionId === requestedBy.connectionId) || null
    : null;

  const pickScreen = () => requesterScreen || screenshares[screenshares.length - 1] || null;
  const pickCamera = () => requesterCamera || cameras[0] || null;

  let chosen = null;
  if (targetPref === 'camera') {
    chosen = pickCamera() || pickScreen();
  } else if (targetPref === 'screenshare') {
    chosen = pickScreen() || pickCamera();
  } else {
    // 'auto': respect explicit camera cues or default to screenshare if active, else requester's camera
    if (wantsSelfCamera && requesterCamera) {
      chosen = requesterCamera;
    } else if (screenshares.length > 0) {
      chosen = pickScreen();
    } else {
      chosen = pickCamera();
    }
  }

  if (!chosen) return null;

  return {
    streamId: chosen.streamId,
    connectionId: chosen.connectionId,
    name: chosen.name,
    isScreenShare: Boolean(chosen.isScreenShare),
  };
}

/**
 * Server-side 3-row Rolling Captions assembler:
 * Consumes ordered WebSocket transcript events and attaches the active speaker's name.
 */
function createServerRollingCaptions() {
  const MAX_ROWS = 3;
  const SILENCE_SPLIT_MS = 900;
  const MAX_WORDS_PER_ROW = 13;

  const openStreams = new Map(); // transcript_id -> { source, speakerName, fullText }
  const lastUpdatedBySpeaker = new Map(); // speakerKey -> { rowId, timestamp }
  const rows = []; // [{ id, source, speakerName, text }]
  let nextRowId = 1;

  function appendText(source, speakerName, text, now = Date.now()) {
    const key = `${source}:${speakerName}`;
    const prev = lastUpdatedBySpeaker.get(key);
    const existingRow = prev && rows.find((r) => r.id === prev.rowId);
    const wordCount = existingRow
      ? existingRow.text.trim().split(/\s+/).filter(Boolean).length
      : 0;

    if (
      existingRow &&
      now - prev.timestamp < SILENCE_SPLIT_MS &&
      wordCount < MAX_WORDS_PER_ROW
    ) {
      existingRow.text += text;
      lastUpdatedBySpeaker.set(key, { rowId: existingRow.id, timestamp: now });
      return;
    }

    const row = { id: nextRowId++, source, speakerName, text: text.trimStart() };
    rows.push(row);
    while (rows.length > MAX_ROWS) rows.shift();
    lastUpdatedBySpeaker.set(key, { rowId: row.id, timestamp: now });
  }

  return {
    handleEvent(evt, activeSpeakerName = 'Room') {
      let finalizedTurn = null;
      let changed = false;

      if (evt.event_type === 'output.transcript.start') {
        const source = evt.source ?? 'model';
        const speakerName = source === 'user' ? activeSpeakerName || 'Room' : 'Vonny';
        openStreams.set(evt.transcript_id, {
          source,
          speakerName,
          fullText: '',
        });
      } else if (
        evt.event_type === 'output.transcript.delta' &&
        evt.transcription_type !== 'interim' &&
        evt.text
      ) {
        let stream = openStreams.get(evt.transcript_id);
        if (!stream) {
          const source = evt.source ?? 'model';
          stream = {
            source,
            speakerName: source === 'user' ? activeSpeakerName || 'Room' : 'Vonny',
            fullText: '',
          };
          openStreams.set(evt.transcript_id, stream);
        }
        stream.fullText += evt.text;
        appendText(stream.source, stream.speakerName, evt.text);
        changed = true;
      } else if (evt.event_type === 'output.transcript.stop') {
        const stream = openStreams.get(evt.transcript_id);
        openStreams.delete(evt.transcript_id);
        if (stream && stream.fullText.trim()) {
          finalizedTurn = {
            source: stream.source,
            speaker: stream.speakerName,
            text: stream.fullText.trim(),
          };
          changed = true;
        }
      }

      return {
        changed,
        rows: rows.map((r) => ({ ...r })),
        finalizedTurn,
      };
    },
    getRows() {
      return rows.map((r) => ({ ...r }));
    },
    reset() {
      openStreams.clear();
      lastUpdatedBySpeaker.clear();
      rows.length = 0;
    },
  };
}

/**
 * Lightweight local fallback parser if both Gemini text models hit a high-demand spike.
 */
function fallbackParseBoardTool(utterance) {
  const clean = String(utterance || '').trim();
  const lower = clean.toLowerCase();

  const timerMatch = lower.match(/(\d+)\s*(second|sec|minute|min)/i);
  if (lower.includes('timer') && timerMatch) {
    const val = Number(timerMatch[1]);
    const isMin = timerMatch[2].startsWith('min');
    return [
      {
        name: 'start_countdown_timer',
        args: {
          duration_seconds: isMin ? val * 60 : val,
          label: 'Meeting Timer',
        },
      },
    ];
  }

  const isTask = /\b(action item|task|todo|to-do)\b/i.test(lower);
  const stripped = clean
    .replace(/^(hey\s+vonny[, ]*)?/i, '')
    .replace(
      /^(please\s+)?(can you\s+)?(add|create|put|pin|make)\s+(a\s+)?(new\s+)?(sticky\s*note|note|action\s*item|task)\s*(to|for|saying|that\s+says|about|:)?\s*/i,
      ''
    )
    .replace(/\s*(to\s+the\s+board|on\s+the\s+board)?\s*(please)?[.!?]*$/i, '')
    .trim();

  if (stripped) {
    return [
      {
        name: 'add_sticky_note',
        args: { type: isTask ? 'task' : 'note', text: stripped },
      },
    ];
  }

  return [];
}

function buildAgentStatePayload(ctx, labelOverride) {
  return {
    state: ctx.agentState === 'WAKING' ? 'LISTENING' : ctx.agentState,
    label: labelOverride ?? ctx.statusLabel,
    wakeWord: ctx.wakeWord,
    robotVoice: ctx.robotVoice,
    modelPreference: ctx.modelPreference,
    activeModel: ctx.activeModel,
    routingMeta: ctx.routingMeta,
  };
}

export function getConnectorStatus(sessionId) {
  if (!active || active.sessionId !== sessionId) {
    return {
      active: false,
      state: 'OFFLINE',
      modelPreference: 'auto',
      activeModel: null,
      routingMeta: null,
    };
  }
  return {
    active: true,
    ...buildAgentStatePayload(active),
  };
}

export async function startConnector({
  applicationId,
  sessionId,
  token,
  wakeWord = 'Hey Vonny',
  robotVoice = false,
  modelPreference = 'auto',
}) {
  const safePref = VALID_MODEL_PREFS.includes(modelPreference) ? modelPreference : 'auto';

  if (active && active.sessionId === sessionId && client.isConnected()) {
    active.wakeWord = wakeWord;
    active.robotVoice = Boolean(robotVoice);
    active.modelPreference = safePref;
    return getConnectorStatus(sessionId);
  }

  if (active || client.isConnected()) {
    await stopAllConnectors();
  }

  const kaomoji = createKaomojiRenderer(VIDEO_W, VIDEO_H);
  const compositor = createStreamCompositor();

  const ctx = {
    sessionId,
    wakeWord,
    robotVoice: Boolean(robotVoice),
    modelPreference: safePref,
    activeModel: null,
    routingMeta: null,
    agentState: 'SLEEPING',
    statusLabel: '',
    readyForAudio: false,
    publisher: null,
    subscribedStreams: new Map(),
    streamMeta: new Map(), // streamId -> { streamId, connectionId, name, isScreenShare }
    speakerStats: new Map(), // streamId -> { streamId, connectionId, name, lastSpokeAt, buckets }
    screenShareIds: new Set(),
    compositor,
    kaomoji,
    robotPhaseRef: { phase: 0 },
    currentAudioLevel: 0,
    liveSession: null,
    lastActivityAt: Date.now(),
    lastModelSpeechAt: 0,

    // Server-assembled Rolling Captions (monotonic seq prevents out-of-order overwrites)
    rollingCaptions: createServerRollingCaptions(),
    captionSeq: 0,
    captionEmitTimer: null,

    // System 1 rolling pre-roll buffers (3-frame webcam burst + 3s sliding PCM window)
    wakeFrames: [],
    wakeAudioChunks: [],
    wakeAudioBytes: 0,
    hasFreshWakeSpeech: false,
    wakeCheckInFlight: false,

    // Audio captured during the ~500ms WAKING handshake so zero syllables are dropped
    wakingAudioChunks: [],

    // Continuous adaptive audio pump queue for Live Interactions WebSocket
    liveAudioQueue: Buffer.alloc(0),

    // Duplex 1 transcript sidecar state (Decision 2 runs unblocked by slow tool extractions)
    duplexPendingUtterances: [],
    duplexSidecarTimer: null,
    duplexDecisionInFlight: false,

    // Pending browser WebMCP tool calls waiting for /api/webmcp/result
    pendingToolCalls: new Map(),

    // Turn-by-turn poll capture state
    pollCapture: null,

    // Timer handles
    kaomojiTimer: null,
    wakeFrameTimer: null,
    wakeTimer: null,
    liveVideoTimer: null,
    liveAudioPumpTimer: null,
    silenceTimer: null,
  };

  active = ctx;

  function setAgentState(nextState, label = '') {
    ctx.agentState = nextState;
    ctx.statusLabel = label;
    emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, label));
  }

  function startKaomojiLoop() {
    ctx.kaomojiTimer = setInterval(() => {
      if (!client.isPublishing() || active !== ctx) return;
      ctx.currentAudioLevel *= 0.82;

      if (
        ctx.liveSession?.isDuplex &&
        ctx.agentState === 'SPEAKING' &&
        Date.now() - ctx.lastModelSpeechAt > 700
      ) {
        setAgentState('LISTENING', 'DUPLEX 1 // LISTENING');
      }

      const visualState = ctx.agentState === 'WAKING' ? 'LISTENING' : ctx.agentState;
      const frameBuf = ctx.kaomoji.renderFrame({
        state: visualState,
        label: ctx.statusLabel,
        wakeWord: ctx.wakeWord,
        audioLevel: ctx.currentAudioLevel,
      });
      client.addVideo({
        data: frameBuf,
        width: VIDEO_W,
        height: VIDEO_H,
        format: 'YUV420P',
      });
    }, Math.round(1000 / VIDEO_FPS));
  }

  function startWakeGateLoop() {
    ctx.wakeFrameTimer = setInterval(() => {
      if (active !== ctx || ctx.agentState !== 'SLEEPING') return;
      const frame = ctx.compositor.buildCompositeJpeg(256, 192, 60);
      if (!frame) return;
      ctx.wakeFrames.push(frame);
      if (ctx.wakeFrames.length > 3) ctx.wakeFrames.shift();
    }, WAKE_FRAME_SAMPLE_MS);

    ctx.wakeTimer = setInterval(async () => {
      if (active !== ctx || ctx.agentState !== 'SLEEPING' || ctx.wakeCheckInFlight) return;

      const hasSpeech = ctx.hasFreshWakeSpeech && ctx.wakeAudioChunks.length > 0;
      ctx.hasFreshWakeSpeech = false;

      const rawPcm = hasSpeech ? Buffer.concat(ctx.wakeAudioChunks) : null;
      const jpegBuffers = ctx.wakeFrames.splice(0);
      const wavBuffer = rawPcm ? pcm16ToWav(rawPcm, IN_SAMPLE_RATE, CHANNELS) : null;

      if (jpegBuffers.length === 0 && !wavBuffer) return;

      // Snapshot the active speaker right as we evaluate the clip
      const requesterAtPoll = hasSpeech ? getActiveSpeaker(ctx) : null;

      ctx.wakeCheckInFlight = true;
      try {
        const verdict = await checkWakeGate({
          wavBuffer,
          jpegBuffers,
          wakeWord: ctx.wakeWord,
          openTasks: getOpenTasks(ctx.sessionId),
          timerRunning: isTimerRunning(ctx.sessionId),
          hasActiveScreenShare: ctx.screenShareIds.size > 0,
        });

        if (active !== ctx || ctx.agentState !== 'SLEEPING') return;

        if (verdict.shouldWake) {
          const preRollAudio =
            verdict.triggeredBy === 'voice' && ctx.wakeAudioChunks.length > 0
              ? Buffer.concat(ctx.wakeAudioChunks)
              : null;

          ctx.wakeAudioChunks = [];
          ctx.wakeAudioBytes = 0;
          ctx.hasFreshWakeSpeech = false;

          const chosenModel =
            ctx.modelPreference === 'auto' ? verdict.selectedModel : ctx.modelPreference;
          const routingMeta =
            ctx.modelPreference === 'auto'
              ? { source: 'auto', confidence: verdict.routingConfidence }
              : { source: 'manual' };

          console.log(
            `[System 1] Waking ${chosenModel} (${verdict.triggeredBy}) — ${verdict.reason}`,
            verdict.scores
          );

          await wakeGeminiLive(ctx, {
            reason: verdict.reason,
            model: chosenModel,
            routingMeta,
            triggeredBy: verdict.triggeredBy,
            initialAudioBuffer: preRollAudio,
          });
        } else if (verdict.quickAction) {
          ctx.wakeAudioChunks = [];
          ctx.wakeAudioBytes = 0;
          ctx.hasFreshWakeSpeech = false;

          const requestedBy = requesterAtPoll || getActiveSpeaker(ctx);
          console.log(
            '[System 1] Instant WebMCP action:',
            verdict.quickAction,
            'by',
            requestedBy?.name || 'unknown',
            verdict.scores
          );
          await runQuickSystemOneAction(ctx, verdict.quickAction, requestedBy);
        }
      } catch (err) {
        console.error('[System 1] Decisions API v2 wake check error:', err.message);
      } finally {
        ctx.wakeCheckInFlight = false;
      }
    }, WAKE_POLL_INTERVAL_MS);
  }

  try {
    await client.connect(applicationId, sessionId, token, {
      sessionSettings: {
        av: {
          videoPublisher: {
            width: VIDEO_W,
            height: VIDEO_H,
            fps: VIDEO_FPS,
            format: 'YUV420P',
          },
          audioPublisher: {
            sampleRate: OUT_SAMPLE_RATE,
            channels: CHANNELS,
          },
          audioSubscribersMix: {
            sampleRate: IN_SAMPLE_RATE,
            channels: CHANNELS,
          },
        },
        logging: {
          level: 'WARN',
        },
      },

      onReadyForAudio: () => {
        ctx.readyForAudio = true;
      },

      onStreamReceived: async (session, stream) => {
        const myConnId = client.getConnection()?.connectionId;
        const meta = parseConnectionMeta(stream.connection?.data);

        if (
          stream.connection?.connectionId === myConnId ||
          meta.role === 'video-connector' ||
          stream.streamId === ctx.publisher?.stream?.streamId
        ) {
          return;
        }

        if (ctx.subscribedStreams.has(stream.streamId)) return;
        ctx.subscribedStreams.set(stream.streamId, stream);

        const isScreenShare =
          ctx.screenShareIds.has(stream.streamId) || Boolean(meta.isScreenShare);
        const displayName = isScreenShare
          ? `${meta.name || 'Participant'} (Screen)`
          : meta.name || 'Participant';

        ctx.streamMeta.set(stream.streamId, {
          streamId: stream.streamId,
          connectionId: stream.connection.connectionId,
          name: displayName,
          isScreenShare,
        });

        ctx.compositor.addStream({
          streamId: stream.streamId,
          connectionId: stream.connection.connectionId,
          name: displayName,
          isScreenShare,
        });

        console.log(`[Connector] Subscribing to ${displayName} (${stream.streamId})`);

        try {
          await client.subscribe(stream, {
            settings: {
              subscribeToAudio: !isScreenShare,
              subscribeToVideo: true,
              videoSettings: {
                preferredResolution: { width: VIDEO_W, height: VIDEO_H },
                preferredFrameRate: VIDEO_FPS,
              },
            },
            onRenderFrame: (subscriber, frame) => {
              ctx.compositor.updateVideoFrame(stream.streamId, frame);
            },
            onAudioData: (subscriber, audioData) => {
              const copy = Buffer.from(audioData.data);
              ctx.compositor.updateAudioActivity(stream.streamId, copy);

              // Track active speaker per individual human stream
              const currentMeta = ctx.streamMeta.get(stream.streamId);
              if (!ctx.screenShareIds.has(stream.streamId) && !currentMeta?.isScreenShare) {
                const rms = computePcm16Rms(copy);
                recordSpeakerActivity(ctx, {
                  streamId: stream.streamId,
                  connectionId: stream.connection.connectionId,
                  name: currentMeta?.name || meta.name || 'Participant',
                  rms,
                });
              }

              if (
                ctx.pollCapture &&
                ctx.pollCapture.connectionId === stream.connection.connectionId
              ) {
                ctx.pollCapture.audioChunks.push(copy);
                ctx.pollCapture.sampleRate = audioData.sampleRate;
                ctx.pollCapture.channels = audioData.numberOfChannels;
              }
            },
            onError: (subscriber, description, code) => {
              console.error(`[Connector] Subscriber error (${code}): ${description}`);
            },
            onDisconnected: () => {
              ctx.subscribedStreams.delete(stream.streamId);
              ctx.streamMeta.delete(stream.streamId);
              ctx.speakerStats.delete(stream.streamId);
              ctx.compositor.removeStream(stream.streamId);
            },
          });
        } catch (err) {
          console.error('[Connector] Subscribe failed:', err);
          ctx.subscribedStreams.delete(stream.streamId);
          ctx.streamMeta.delete(stream.streamId);
          ctx.speakerStats.delete(stream.streamId);
          ctx.compositor.removeStream(stream.streamId);
        }
      },

      onStreamDropped: (session, stream) => {
        ctx.subscribedStreams.delete(stream.streamId);
        ctx.screenShareIds.delete(stream.streamId);
        ctx.streamMeta.delete(stream.streamId);
        ctx.speakerStats.delete(stream.streamId);
        ctx.compositor.removeStream(stream.streamId);
      },

      onAudioData: (session, audioData) => {
        const copy = Buffer.from(audioData.data);
        const rms = computePcm16Rms(copy);

        if (ctx.agentState === 'SLEEPING') {
          ctx.wakeAudioChunks.push(copy);
          ctx.wakeAudioBytes += copy.byteLength;
          if (rms >= WAKE_AUDIO_RMS_THRESHOLD) {
            ctx.hasFreshWakeSpeech = true;
          }
          while (ctx.wakeAudioBytes > MAX_PREROLL_BYTES && ctx.wakeAudioChunks.length > 1) {
            const removed = ctx.wakeAudioChunks.shift();
            ctx.wakeAudioBytes -= removed.byteLength;
          }
          return;
        }

        if (ctx.agentState === 'WAKING') {
          ctx.wakingAudioChunks.push(copy);
          if (rms >= WAKE_AUDIO_RMS_THRESHOLD) {
            ctx.currentAudioLevel = Math.min(1, rms * 5);
          }
          return;
        }

        if (ctx.agentState === 'RESEARCHING' || ctx.agentState === 'POLLING') {
          return;
        }

        if (ctx.liveSession) {
          if (rms >= WAKE_AUDIO_RMS_THRESHOLD) {
            ctx.lastActivityAt = Date.now();
            if (ctx.agentState === 'LISTENING') {
              ctx.currentAudioLevel = Math.min(1, rms * 5);
            }
          }

          ctx.liveAudioQueue = Buffer.concat([ctx.liveAudioQueue, copy]);
          if (ctx.liveAudioQueue.byteLength > MAX_LIVE_QUEUE_BYTES) {
            ctx.liveAudioQueue = ctx.liveAudioQueue.subarray(
              ctx.liveAudioQueue.byteLength - MAX_LIVE_QUEUE_BYTES
            );
          }
        }
      },

      onError: (session, description, code) => {
        console.error(`[Connector] Session error (${code}): ${description}`);
      },

      onDisconnected: () => {
        cleanupContext(ctx);
      },
    });

    ctx.publisher = await client.publish({
      settings: {
        name: 'Vonny AI Assistant',
        hasAudio: true,
        hasVideo: true,
        audioSettings: {
          enableStereoMode: false,
        },
      },
      onError: (publisher, description, code) => {
        console.error(`[Connector] Publisher error (${code}): ${description}`);
      },
      onStreamDestroyed: () => {
        ctx.publisher = null;
      },
    });

    startKaomojiLoop();
    startWakeGateLoop();
    setAgentState('SLEEPING', `SAY "${ctx.wakeWord.toUpperCase()}" OR WAVE`);

    console.log(`[Connector] Vonny joined session ${sessionId} (SLEEPING / Decisions v2 active)`);
    return getConnectorStatus(sessionId);
  } catch (err) {
    await stopAllConnectors();
    throw err;
  }
}

/**
 * Throttles ordered server-side caption snapshots so Vonage Signals never race or drop opening words.
 */
function scheduleCaptionEmit(ctx, immediate = false) {
  if (active !== ctx) return;

  const pushNow = () => {
    clearTimeout(ctx.captionEmitTimer);
    ctx.captionEmitTimer = null;
    if (active !== ctx) return;
    const seq = ++ctx.captionSeq;
    emitSignal(ctx.sessionId, 'caption_state', {
      seq,
      rows: ctx.rollingCaptions.getRows(),
    });
  };

  if (immediate) {
    pushNow();
  } else if (!ctx.captionEmitTimer) {
    ctx.captionEmitTimer = setTimeout(pushNow, CAPTION_EMIT_THROTTLE_MS);
  }
}

function handleOrderedTranscriptEvent(ctx, liveSession, evt) {
  const speaker = evt.source === 'user' ? getActiveSpeaker(ctx) : null;
  const { changed, finalizedTurn } = ctx.rollingCaptions.handleEvent(evt, speaker?.name || 'Room');

  if (changed) {
    scheduleCaptionEmit(ctx, Boolean(finalizedTurn));
  }

  if (finalizedTurn) {
    emitSignal(ctx.sessionId, 'transcript', {
      speaker: finalizedTurn.speaker,
      text: finalizedTurn.text,
    });

    if (liveSession.isDuplex && finalizedTurn.source === 'user') {
      ctx.duplexPendingUtterances.push({
        text: finalizedTurn.text,
        requestedBy: speaker || getActiveSpeaker(ctx),
      });
      clearTimeout(ctx.duplexSidecarTimer);
      ctx.duplexSidecarTimer = setTimeout(() => {
        flushDuplexSidecar(ctx);
      }, SIDECAR_DEBOUNCE_MS);
    }
  }
}

/**
 * Executes a wake-free System 1 quick action directly via Vonage Signaling + Board Store
 * without waking Live Interactions.
 */
async function runQuickSystemOneAction(ctx, quickAction, requestedBy = null) {
  const { tool, args } = quickAction;
  const callId = crypto.randomBytes(4).toString('hex');
  const captureTarget =
    tool === 'capture_board_photo' ? resolvePhotoCaptureTarget(ctx, args, requestedBy) : null;

  if (tool === 'complete_action_item') {
    toggleOrCompleteItem(ctx.sessionId, { id: args.id, completed: true });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
  } else if (tool === 'stop_timer') {
    stopBoardTimer(ctx.sessionId);
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
  }

  await emitSignal(ctx.sessionId, 'webmcp_call', {
    callId,
    tool,
    args,
    source: 'decisions-api-v2',
    requestedBy,
    captureTarget,
  });

  const who = requestedBy?.name ? ` for ${requestedBy.name}` : '';
  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'System 1 (Decisions v2)',
    text: `Ran "${tool}"${who} directly while Vonny stayed asleep.`,
  });
}

/**
 * Fast Duplex 1 Decision 2 classifier (~120ms):
 * Releases its lock immediately after classification so slow tool extractions NEVER block sleep phrases!
 */
async function flushDuplexSidecar(ctx) {
  if (
    active !== ctx ||
    !ctx.liveSession?.isDuplex ||
    ctx.duplexDecisionInFlight ||
    ctx.agentState === 'SLEEPING' ||
    ctx.agentState === 'POLLING'
  ) {
    return;
  }

  const batch = ctx.duplexPendingUtterances.splice(0);
  const utterance = batch
    .map((b) => b.text)
    .join(' ')
    .trim();
  if (utterance.length < 3) return;

  const requestedBy =
    [...batch].reverse().find((b) => b.requestedBy)?.requestedBy || getActiveSpeaker(ctx);

  ctx.duplexDecisionInFlight = true;
  let verdict = null;
  const openTasks = getOpenTasks(ctx.sessionId);
  const timerRunning = isTimerRunning(ctx.sessionId);

  try {
    verdict = await classifyDuplexSidecarIntent({
      utterance,
      openTasks,
      timerRunning,
    });
  } catch (err) {
    console.error('[Duplex Sidecar] Decision 2 error:', err.message);
  } finally {
    ctx.duplexDecisionInFlight = false;
    if (ctx.duplexPendingUtterances.length > 0 && active === ctx && ctx.liveSession?.isDuplex) {
      flushDuplexSidecar(ctx);
    }
  }

  if (!verdict || active !== ctx || !ctx.liveSession?.isDuplex) return;

  console.log(
    `[Duplex Sidecar] (${requestedBy?.name || 'Room'}) "${utterance}" -> ${verdict.intent} (${verdict.confidence.toFixed(2)})`
  );

  if (verdict.intent === 'none') return;

  if (verdict.intent === 'go_to_sleep' && verdict.confidence >= 0.72) {
    await emitSignal(ctx.sessionId, 'transcript', {
      speaker: 'Duplex Sidecar (Decision 2)',
      text: `Sleep phrase detected ("${utterance}") — returning to sleep mode.`,
    });
    setTimeout(() => {
      if (active === ctx && ctx.liveSession?.isDuplex) {
        putToSleep(ctx, 'Sleep phrase detected');
      }
    }, 1500);
    return;
  }

  if (verdict.intent === 'switch_to_assistant' && verdict.confidence >= 0.8) {
    await putToSleep(ctx, 'Switching to Live 1');
    await wakeGeminiLive(ctx, {
      reason: 'Switched to structured Assistant mode',
      model: 'gemini-live-1',
      routingMeta: { source: 'escalated' },
      triggeredBy: 'escalated',
    });
    return;
  }

  if (verdict.intent === 'capture_board_photo' && verdict.confidence >= 0.8) {
    ctx.lastActivityAt = Date.now();
    const wantsCamera = /\b(me|my|camera|webcam|selfie|holding)\b/i.test(utterance);
    await bridgeWebMcpToolCall(
      ctx,
      'capture_board_photo',
      { caption: 'Board Snapshot', target: wantsCamera ? 'camera' : 'auto' },
      { sourceOverride: 'duplex-sidecar', requestedBy }
    );
    return;
  }

  if (verdict.intent === 'stop_timer' && verdict.confidence >= 0.8) {
    ctx.lastActivityAt = Date.now();
    await bridgeWebMcpToolCall(ctx, 'stop_timer', {}, { sourceOverride: 'duplex-sidecar', requestedBy });
    return;
  }

  if (verdict.intent.startsWith('complete_task__') && verdict.confidence >= 0.8) {
    ctx.lastActivityAt = Date.now();
    const taskId = verdict.intent.replace('complete_task__', '');
    await bridgeWebMcpToolCall(
      ctx,
      'complete_action_item',
      { id: taskId },
      { sourceOverride: 'duplex-sidecar', requestedBy }
    );
    return;
  }

  if (
    (verdict.intent === 'board_tool' || verdict.intent === 'deep_research') &&
    verdict.confidence >= 0.74
  ) {
    ctx.lastActivityAt = Date.now();
    executeDuplexExtractionAsync(ctx, {
      utterance,
      intent: verdict.intent,
      openTasks,
      requestedBy,
    });
  }
}

async function executeDuplexExtractionAsync(ctx, { utterance, intent, openTasks, requestedBy }) {
  let calls = [];
  try {
    calls = await extractSidecarToolCalls({
      utterance,
      webMcpTools: getSessionWebMcpTools(ctx.sessionId),
      openTasks,
    });
  } catch (err) {
    console.warn(`[Duplex Sidecar] LLM extraction failed (${err.message}); using local fallback.`);
    if (intent === 'deep_research') {
      calls = [{ name: 'deep_research', args: { query: utterance, pin_to_board: true } }];
    } else {
      calls = fallbackParseBoardTool(utterance);
    }
  }

  if (active !== ctx) return;

  for (const call of calls) {
    console.log(`[Duplex Sidecar] Executing ${call.name}`, call.args);
    if (call.name === 'deep_research') {
      await runSidecarDeepResearch(ctx, call.args);
    } else {
      await bridgeWebMcpToolCall(ctx, call.name, call.args, {
        sourceOverride: 'duplex-sidecar',
        requestedBy,
      });
    }
  }
}

async function runSidecarDeepResearch(ctx, args = {}) {
  const query = String(args.query || '').trim();
  if (!query) return;

  const prevLabel = ctx.statusLabel;
  ctx.agentState = 'RESEARCHING';
  ctx.statusLabel = 'RESEARCHING (MIC PAUSED)';
  await emitSignal(
    ctx.sessionId,
    'agent_state',
    buildAgentStatePayload(ctx, `Researching: ${query.slice(0, 50)}`)
  );
  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'Duplex Sidecar',
    text: `Paused listening to research: "${query}"`,
  });

  try {
    const jpegBuffer = args.include_visual_context
      ? ctx.compositor.buildCompositeJpeg(VIDEO_W, VIDEO_H, 80)
      : null;
    const research = await runDeepResearch({ query, jpegBuffer });

    addBoardItem(ctx.sessionId, {
      type: 'note',
      text: `Research (${query}): ${research.answer}`,
      source: 'vonny-research',
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'transcript', {
      speaker: 'Vonny Research',
      text: research.answer,
    });
  } catch (err) {
    await emitSignal(ctx.sessionId, 'transcript', {
      speaker: 'System',
      text: `Research failed: ${err.message}`,
    });
  } finally {
    if (active === ctx && ctx.liveSession) {
      ctx.agentState = 'LISTENING';
      ctx.statusLabel = prevLabel || 'DUPLEX 1 // LISTENING';
      ctx.lastActivityAt = Date.now();
      await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, 'Research pinned to board'));
    }
  }
}

/**
 * Transitions Vonny from SLEEPING -> WAKING -> LISTENING and opens a Live Interactions session
 * on either `gemini-live-duplex-1` or `gemini-live-1`, replaying any single-breath pre-roll audio.
 */
export async function wakeGeminiLive(
  ctx = active,
  {
    reason = 'Manual wake',
    model = null,
    routingMeta = null,
    handoffContext = '',
    triggeredBy = 'manual',
    initialAudioBuffer = null,
  } = {}
) {
  if (!ctx || ctx.liveSession || ctx.agentState === 'WAKING') return;

  const targetModel =
    model ||
    (ctx.modelPreference === 'auto'
      ? ctx.screenShareIds.size > 0
        ? 'gemini-live-duplex-1'
        : 'gemini-live-1'
      : ctx.modelPreference);

  const shortTag = targetModel === 'gemini-live-duplex-1' ? 'DUPLEX 1' : 'LIVE 1';

  ctx.agentState = 'WAKING';
  ctx.wakingAudioChunks = [];
  ctx.rollingCaptions.reset();
  ctx.duplexPendingUtterances = [];
  clearTimeout(ctx.duplexSidecarTimer);
  ctx.duplexSidecarTimer = null;
  ctx.activeModel = targetModel;
  ctx.routingMeta = routingMeta || { source: ctx.modelPreference === 'auto' ? 'auto' : 'manual' };
  ctx.lastActivityAt = Date.now();
  ctx.lastModelSpeechAt = 0;
  ctx.liveAudioQueue = Buffer.alloc(0);
  ctx.statusLabel = `${shortTag} // WAKING UP...`;

  scheduleCaptionEmit(ctx, true);
  await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, `${shortTag}: ${reason}`));
  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'System',
    text: `Vonny woke up in ${shortTag} mode (${reason}).`,
  });

  const webMcpTools = getSessionWebMcpTools(ctx.sessionId);

  try {
    const liveSession = await createLiveAgentSession({
      model: targetModel,
      wakeWord: ctx.wakeWord,
      wakeReason: reason,
      handoffContext,
      webMcpTools,

      onAudioChunk: (pcm24kBuf) => {
        if (!ctx.readyForAudio || !client.isPublishing() || active !== ctx) return;
        const evenLen = pcm24kBuf.byteLength - (pcm24kBuf.byteLength % 2);
        if (evenLen <= 0) return;

        const rawSlice =
          evenLen === pcm24kBuf.byteLength ? pcm24kBuf : pcm24kBuf.subarray(0, evenLen);
        const rms = computePcm16Rms(rawSlice);
        const isAudible = !liveSession.isDuplex || rms >= DUPLEX_SPEECH_RMS_THRESHOLD;

        const finalBuf =
          ctx.robotVoice && isAudible
            ? applyRobotVoice(rawSlice, OUT_SAMPLE_RATE, ctx.robotPhaseRef)
            : rawSlice;

        if (isAudible) {
          ctx.lastActivityAt = Date.now();
          ctx.lastModelSpeechAt = Date.now();
          ctx.currentAudioLevel = Math.min(1, rms * 4.5);

          if (
            ctx.agentState !== 'SPEAKING' &&
            ctx.agentState !== 'RESEARCHING' &&
            ctx.agentState !== 'POLLING'
          ) {
            ctx.agentState = 'SPEAKING';
            ctx.statusLabel = `${shortTag} // SPEAKING`;
            emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, `${shortTag}: Speaking`));
          }
        }

        client.addAudio({
          data: finalBuf,
          sampleRate: OUT_SAMPLE_RATE,
          numberOfChannels: CHANNELS,
          numberOfFrames: finalBuf.byteLength >> 1,
        });
      },

      onInterrupted: () => {
        if (client.isConnected()) {
          client.clearMediaBuffers();
        }
        ctx.lastActivityAt = Date.now();
        if (ctx.agentState === 'SPEAKING') {
          ctx.agentState = 'LISTENING';
          ctx.statusLabel = `${shortTag} // LISTENING`;
          emitSignal(
            ctx.sessionId,
            'agent_state',
            buildAgentStatePayload(ctx, `${shortTag}: Interrupted — listening`)
          );
        }
      },

      onIdle: () => {
        ctx.lastActivityAt = Date.now();
        if (ctx.agentState === 'SPEAKING') {
          ctx.agentState = 'LISTENING';
          ctx.statusLabel = `${shortTag} // LISTENING`;
          emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, `${shortTag}: Listening`));
        }
      },

      onTranscriptEvent: (evt) => {
        handleOrderedTranscriptEvent(ctx, liveSession, evt);
      },

      onUsageUpdate: (usage) => {
        console.log(`[Live Interactions] Usage (${shortTag}):`, usage);
      },

      onToolCall: async (fc) => {
        await handleLiveToolCall(ctx, fc);
      },

      onClose: () => {
        if (ctx.liveSession === liveSession) {
          ctx.liveSession = null;
          if (ctx.agentState !== 'SLEEPING' && ctx.agentState !== 'POLLING') {
            putToSleep(ctx, 'Live session closed');
          }
        }
      },

      onError: (err) => {
        emitSignal(ctx.sessionId, 'transcript', {
          speaker: 'System',
          text: `${shortTag} error: ${err.message || err}`,
        });
      },
    });

    if (active !== ctx || ctx.agentState !== 'WAKING') {
      await liveSession.close();
      return;
    }

    ctx.liveSession = liveSession;

    const replayParts = [];
    if (initialAudioBuffer && initialAudioBuffer.byteLength > 0) {
      replayParts.push(initialAudioBuffer);
    }
    if (ctx.wakingAudioChunks.length > 0) {
      replayParts.push(...ctx.wakingAudioChunks);
    }
    ctx.wakingAudioChunks = [];

    if (replayParts.length > 0) {
      let combined = Buffer.concat(replayParts);
      if (combined.byteLength > MAX_LIVE_QUEUE_BYTES) {
        combined = combined.subarray(combined.byteLength - MAX_LIVE_QUEUE_BYTES);
      }
      ctx.liveAudioQueue = combined;
    }

    ctx.agentState = 'LISTENING';
    ctx.statusLabel = `${shortTag} // LISTENING`;
    await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, `${shortTag}: Listening`));

    const initialFrame = ctx.compositor.buildCompositeJpeg(VIDEO_W, VIDEO_H, 75);
    if (initialFrame) {
      liveSession.sendVideo(initialFrame);
    }

    function pumpLiveAudio() {
      if (active !== ctx || ctx.liveSession !== liveSession) return;

      const paused = ctx.agentState === 'RESEARCHING' || ctx.agentState === 'POLLING';
      if (paused) {
        ctx.liveAudioQueue = Buffer.alloc(0);
        liveSession.sendAudio(SILENCE_100MS_CHUNK);
        ctx.liveAudioPumpTimer = setTimeout(pumpLiveAudio, LIVE_AUDIO_CHUNK_MS);
        return;
      }

      if (ctx.liveAudioQueue.byteLength >= LIVE_AUDIO_CHUNK_BYTES) {
        const chunk = ctx.liveAudioQueue.subarray(0, LIVE_AUDIO_CHUNK_BYTES);
        ctx.liveAudioQueue = ctx.liveAudioQueue.subarray(LIVE_AUDIO_CHUNK_BYTES);
        liveSession.sendAudio(chunk);

        const catchingUp = ctx.liveAudioQueue.byteLength >= LIVE_AUDIO_CHUNK_BYTES * 2;
        ctx.liveAudioPumpTimer = setTimeout(
          pumpLiveAudio,
          catchingUp ? LIVE_AUDIO_CATCHUP_MS : LIVE_AUDIO_CHUNK_MS
        );
      } else if (ctx.liveAudioQueue.byteLength > 0) {
        const padded = Buffer.alloc(LIVE_AUDIO_CHUNK_BYTES);
        ctx.liveAudioQueue.copy(padded, 0);
        ctx.liveAudioQueue = Buffer.alloc(0);
        liveSession.sendAudio(padded);
        ctx.liveAudioPumpTimer = setTimeout(pumpLiveAudio, LIVE_AUDIO_CHUNK_MS);
      } else {
        liveSession.sendAudio(SILENCE_100MS_CHUNK);
        ctx.liveAudioPumpTimer = setTimeout(pumpLiveAudio, LIVE_AUDIO_CHUNK_MS);
      }
    }
    pumpLiveAudio();

    ctx.liveVideoTimer = setInterval(() => {
      if (!ctx.liveSession || ctx.agentState === 'RESEARCHING' || ctx.agentState === 'POLLING') {
        return;
      }
      const jpegBuf = ctx.compositor.buildCompositeJpeg(VIDEO_W, VIDEO_H, 75);
      if (jpegBuf) {
        ctx.liveSession.sendVideo(jpegBuf);
      }
    }, 1000);

    ctx.silenceTimer = setInterval(() => {
      if (!ctx.liveSession) return;
      if (
        ctx.agentState === 'RESEARCHING' ||
        ctx.agentState === 'POLLING' ||
        ctx.agentState === 'SPEAKING'
      ) {
        ctx.lastActivityAt = Date.now();
        return;
      }
      if (Date.now() - ctx.lastActivityAt >= SILENCE_SLEEP_MS) {
        putToSleep(ctx, 'Idle timeout (20s silence)');
      }
    }, 2000);

    if (!liveSession.isDuplex && triggeredBy !== 'voice') {
      liveSession.sendText(
        `You were just woken up (${reason}). Give a quick, friendly 1-sentence greeting like "Hey, I'm here—how can I help?"`
      );
    }
  } catch (err) {
    console.error(`[Connector] Failed to open ${targetModel}:`, err);
    ctx.wakingAudioChunks = [];
    await putToSleep(ctx, `Could not connect to ${shortTag}`);
  }
}

export async function putToSleep(ctx = active, reason = 'Sleeping') {
  if (!ctx) return;

  if (ctx.liveAudioPumpTimer) {
    clearTimeout(ctx.liveAudioPumpTimer);
    ctx.liveAudioPumpTimer = null;
  }
  if (ctx.liveVideoTimer) {
    clearInterval(ctx.liveVideoTimer);
    ctx.liveVideoTimer = null;
  }
  if (ctx.silenceTimer) {
    clearInterval(ctx.silenceTimer);
    ctx.silenceTimer = null;
  }
  if (ctx.duplexSidecarTimer) {
    clearTimeout(ctx.duplexSidecarTimer);
    ctx.duplexSidecarTimer = null;
  }
  if (ctx.captionEmitTimer) {
    clearTimeout(ctx.captionEmitTimer);
    ctx.captionEmitTimer = null;
  }
  ctx.duplexPendingUtterances = [];
  ctx.liveAudioQueue = Buffer.alloc(0);
  ctx.wakingAudioChunks = [];
  ctx.wakeAudioChunks = [];
  ctx.wakeAudioBytes = 0;
  ctx.hasFreshWakeSpeech = false;

  if (ctx.liveSession) {
    const oldSession = ctx.liveSession;
    ctx.liveSession = null;
    await oldSession.close();
  }

  ctx.activeModel = null;
  ctx.routingMeta = null;
  ctx.agentState = 'SLEEPING';
  ctx.statusLabel = `SAY "${ctx.wakeWord.toUpperCase()}" OR WAVE`;

  await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, reason));
  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'System',
    text: `Vonny went to sleep (${reason}).`,
  });
}

async function handleLiveToolCall(ctx, fc) {
  const callId = fc.call_id;
  const name = fc.name;
  const args = fc.arguments || {};
  const requestedBy = getActiveSpeaker(ctx);
  console.log(
    `[Live Interactions] Tool call (${ctx.activeModel}) by ${requestedBy?.name || 'unknown'}: ${name}`,
    args
  );

  if (name === 'go_to_sleep') {
    ctx.liveSession?.sendToolResult({
      callId,
      name,
      result: { status: 'going_to_sleep', message: 'Returning to low-cost sleep mode.' },
    });
    setTimeout(() => {
      if (active === ctx && ctx.liveSession) {
        putToSleep(ctx, args.farewell || 'User dismissed Vonny');
      }
    }, 2500);
    return;
  }

  if (name === 'switch_to_duplex_mode') {
    const topic = String(args.topic || 'collaborative brainstorming').trim();
    ctx.liveSession?.sendToolResult({
      callId,
      name,
      result: { status: 'switching', target: 'gemini-live-duplex-1', topic },
    });

    setTimeout(async () => {
      if (active !== ctx) return;
      await putToSleep(ctx, 'Switching to Duplex 1');
      await wakeGeminiLive(ctx, {
        reason: 'Escalated to full-duplex brainstorming',
        model: 'gemini-live-duplex-1',
        routingMeta: { source: 'escalated' },
        triggeredBy: 'escalated',
        handoffContext: `The team asked to switch into full-duplex brainstorming mode about: ${topic}. Jump right in naturally.`,
      });
    }, 1500);
    return;
  }

  if (name === 'deep_research') {
    const prevLabel = ctx.statusLabel;
    ctx.agentState = 'RESEARCHING';
    ctx.statusLabel = 'RESEARCHING (MIC PAUSED)';
    await emitSignal(
      ctx.sessionId,
      'agent_state',
      buildAgentStatePayload(ctx, `Researching: ${String(args.query || '').slice(0, 50)}`)
    );
    await emitSignal(ctx.sessionId, 'transcript', {
      speaker: 'System',
      text: `Vonny paused room listening to research: "${args.query}"`,
    });

    try {
      const jpegBuffer = args.include_visual_context
        ? ctx.compositor.buildCompositeJpeg(VIDEO_W, VIDEO_H, 80)
        : null;
      const research = await runDeepResearch({ query: args.query, jpegBuffer });

      if (args.pin_to_board) {
        addBoardItem(ctx.sessionId, {
          type: 'note',
          text: `Research (${args.query}): ${research.answer}`,
          source: requestedBy?.name ? `${requestedBy.name} via research` : 'vonny-research',
        });
        await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
      }

      ctx.agentState = 'LISTENING';
      ctx.statusLabel = prevLabel || 'DELIVERING ANSWER...';
      ctx.lastActivityAt = Date.now();
      await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, 'Research complete'));

      ctx.liveSession?.sendToolResult({
        callId,
        name,
        result: {
          summary: research.answer,
          groundedWithSearch: research.grounded,
          pinnedToBoard: Boolean(args.pin_to_board),
        },
      });
    } catch (err) {
      ctx.agentState = 'LISTENING';
      ctx.liveSession?.sendToolResult({
        callId,
        name,
        isError: true,
        result: { error: `Research failed: ${err.message}` },
      });
    }
    return;
  }

  const result = await bridgeWebMcpToolCall(ctx, name, args, { requestedBy });
  ctx.liveSession?.sendToolResult({
    callId,
    name,
    isError: result?.ok === false,
    result,
  });
}

async function bridgeWebMcpToolCall(
  ctx,
  tool,
  args = {},
  { sourceOverride = null, requestedBy = null } = {}
) {
  const callId = crypto.randomBytes(4).toString('hex');
  const sourceTag = sourceOverride || ctx.activeModel || 'gemini-live';
  const requester = requestedBy || getActiveSpeaker(ctx);

  if (tool === 'add_sticky_note') {
    let resolvedAssignee = args.assignee ? String(args.assignee).trim() : undefined;
    // Automatically resolve "me / myself / I" to the active speaker's name
    if (resolvedAssignee && /^(me|myself|i|the speaker|user)$/i.test(resolvedAssignee) && requester?.name) {
      resolvedAssignee = requester.name;
    }

    const item = addBoardItem(ctx.sessionId, {
      type: args.type === 'task' ? 'task' : 'note',
      text: args.text,
      assignee: resolvedAssignee,
      source: requester?.name || 'vonny',
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', {
      callId,
      tool,
      args: { ...args, ...(resolvedAssignee ? { assignee: resolvedAssignee } : {}) },
      source: sourceTag,
      requestedBy: requester,
    });
    return item ? { ok: true, item, requestedBy: requester?.name } : { ok: false, error: 'Empty note text' };
  }

  if (tool === 'complete_action_item') {
    let targetId = args.id;
    let query = args.query;

    // If user said "complete my task" without a specific ID, prioritize tasks assigned to the speaker
    if (!targetId && requester?.name && /\bmy\b/i.test(String(query || ''))) {
      const myTasks = getOpenTasks(ctx.sessionId).filter(
        (t) => t.assignee && t.assignee.toLowerCase() === requester.name.toLowerCase()
      );
      if (myTasks.length === 1) {
        targetId = myTasks[0].id;
      }
    }

    const updated = toggleOrCompleteItem(ctx.sessionId, {
      id: targetId,
      query,
      completed: true,
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', {
      callId,
      tool,
      args,
      source: sourceTag,
      requestedBy: requester,
    });
    return updated
      ? { ok: true, completedItem: updated.text }
      : { ok: false, error: 'Matching item not found' };
  }

  if (tool === 'start_countdown_timer') {
    const timer = startBoardTimer(ctx.sessionId, {
      durationSeconds: args.duration_seconds ?? args.durationSeconds ?? 60,
      label: args.label || 'Meeting Timer',
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', {
      callId,
      tool,
      args,
      source: sourceTag,
      requestedBy: requester,
    });
    return { ok: true, timer };
  }

  if (tool === 'stop_timer') {
    stopBoardTimer(ctx.sessionId);
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', {
      callId,
      tool,
      args,
      source: sourceTag,
      requestedBy: requester,
    });
    return { ok: true, message: 'Timer stopped.' };
  }

  if (tool === 'launch_poll') {
    try {
      const poll = createBoardPoll(ctx.sessionId, {
        question: args.question,
        options: args.options,
      });
      await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
      await emitSignal(ctx.sessionId, 'webmcp_call', {
        callId,
        tool,
        args,
        source: sourceTag,
        requestedBy: requester,
      });

      setTimeout(() => {
        if (active === ctx) {
          runAccessiblePoll(ctx, poll);
        }
      }, 2800);

      return {
        ok: true,
        pollId: poll.id,
        message: 'Poll launched! Turn-by-turn voice and finger-count voting will begin in 3 seconds.',
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // Client-executed media tool (capture_board_photo) targeted to the speaker's stream or active screenshare
  const captureTarget =
    tool === 'capture_board_photo' ? resolvePhotoCaptureTarget(ctx, args, requester) : null;

  const resultPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      ctx.pendingToolCalls.delete(callId);
      resolve({ ok: true, note: 'Signal dispatched to browser.' });
    }, 8000);
    ctx.pendingToolCalls.set(callId, { resolve, timer });
  });

  await emitSignal(ctx.sessionId, 'webmcp_call', {
    callId,
    tool,
    args,
    source: sourceTag,
    requestedBy: requester,
    captureTarget,
  });

  return resultPromise;
}

export function resolveWebMcpToolResult(callId, result) {
  if (!active || !active.pendingToolCalls.has(callId)) return false;
  const pending = active.pendingToolCalls.get(callId);
  clearTimeout(pending.timer);
  active.pendingToolCalls.delete(callId);
  pending.resolve(result || { ok: true });
  return true;
}

/**
 * Accessible Turn-by-Turn Multimodal Poll (Decisions API v2 only).
 */
export async function runAccessiblePoll(ctx = active, poll) {
  if (!ctx || !poll) return;

  const previousState = ctx.liveSession ? 'LISTENING' : 'SLEEPING';
  ctx.agentState = 'POLLING';
  ctx.statusLabel = 'TURN-BY-TURN VOTING';

  await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, `Poll: ${poll.question}`));

  const participants = ctx.compositor.getActiveHumanParticipants();
  if (participants.length === 0) {
    closeBoardPoll(ctx.sessionId);
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    ctx.agentState = previousState;
    return;
  }

  for (const voter of participants) {
    if (active !== ctx) return;

    const endsAt = Date.now() + POLL_TURN_DURATION_MS;
    setPollCurrentVoter(ctx.sessionId, {
      connectionId: voter.connectionId,
      name: voter.name,
      endsAt,
    });
    ctx.statusLabel = `VOTE: ${voter.name.toUpperCase()}`;

    await emitSignal(ctx.sessionId, 'poll_turn', {
      pollId: poll.id,
      question: poll.question,
      options: poll.options,
      voterConnectionId: voter.connectionId,
      voterName: voter.name,
      endsAt,
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));

    let manualVoteOption = null;
    const manualPromise = new Promise((resolve) => {
      ctx.pollCapture = {
        connectionId: voter.connectionId,
        audioChunks: [],
        sampleRate: 48000,
        channels: 1,
        manualVoteResolve: (optIdx) => {
          manualVoteOption = optIdx;
          resolve('manual');
        },
      };
    });

    const snapshots = [];
    const raceStep = (ms) => Promise.race([sleep(ms), manualPromise]);

    await raceStep(1800);
    if (manualVoteOption === null) {
      const snap1 = ctx.compositor.getStreamSnapshotJpeg(voter.streamId, 320, 240, 72);
      if (snap1) snapshots.push(snap1);
      await raceStep(2000);
    }
    if (manualVoteOption === null) {
      const snap2 = ctx.compositor.getStreamSnapshotJpeg(voter.streamId, 320, 240, 72);
      if (snap2) snapshots.push(snap2);
      await raceStep(POLL_TURN_DURATION_MS - 3800);
    }

    const captured = ctx.pollCapture;
    ctx.pollCapture = null;

    if (manualVoteOption !== null) {
      recordPollVote(ctx.sessionId, {
        connectionId: voter.connectionId,
        name: voter.name,
        optionIndex: manualVoteOption,
        method: 'click',
        confidence: 1,
      });
    } else if (captured) {
      const rawPcm = captured.audioChunks.length > 0 ? Buffer.concat(captured.audioChunks) : null;
      const hasSpeech = rawPcm && computePcm16Rms(rawPcm) >= WAKE_AUDIO_RMS_THRESHOLD;
      const wavBuffer = hasSpeech
        ? pcm16ToWav(rawPcm, captured.sampleRate, captured.channels)
        : null;

      try {
        const result = await classifyPollVote({
          wavBuffer,
          jpegBuffers: snapshots,
          question: poll.question,
          options: poll.options,
        });

        console.log(`[Poll] ${voter.name} ->`, result);

        if (result.choice.startsWith('option_') && result.confidence >= 0.65) {
          const idx = Number(result.choice.replace('option_', '')) - 1;
          recordPollVote(ctx.sessionId, {
            connectionId: voter.connectionId,
            name: voter.name,
            optionIndex: idx,
            method:
              hasSpeech && snapshots.length
                ? 'voice+gesture'
                : hasSpeech
                  ? 'voice'
                  : 'gesture',
            confidence: result.confidence,
          });
        }
      } catch (err) {
        console.error(`[Poll] Decisions v2 vote check failed for ${voter.name}:`, err.message);
      }
    }

    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
  }

  closeBoardPoll(ctx.sessionId);
  await emitSignal(ctx.sessionId, 'poll_turn', { pollId: poll.id, finished: true });
  await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));

  ctx.agentState = ctx.liveSession ? 'LISTENING' : 'SLEEPING';
  ctx.statusLabel = ctx.liveSession
    ? 'POLL COMPLETE'
    : `SAY "${ctx.wakeWord.toUpperCase()}" OR WAVE`;
  ctx.lastActivityAt = Date.now();

  await emitSignal(ctx.sessionId, 'agent_state', buildAgentStatePayload(ctx, 'Poll complete'));

  if (ctx.liveSession && !ctx.liveSession.isDuplex) {
    const board = getBoardSnapshot(ctx.sessionId);
    const tally = board.poll.options.map((opt, idx) => {
      const count = Object.values(board.poll.votes).filter((v) => v.optionIndex === idx).length;
      return `${opt}: ${count}`;
    });
    ctx.liveSession.sendText(
      `The poll "${board.poll.question}" just finished! Results: ${tally.join(', ')}. Announce the winning result briefly.`
    );
  }
}

export function submitManualPollVote(sessionId, { connectionId, name, optionIndex }) {
  if (active && active.sessionId === sessionId && active.pollCapture?.connectionId === connectionId) {
    active.pollCapture.manualVoteResolve(optionIndex);
    return true;
  }
  const updated = recordPollVote(sessionId, {
    connectionId,
    name,
    optionIndex,
    method: 'click',
    confidence: 1,
  });
  return Boolean(updated);
}

export function registerScreenShareStream(sessionId, streamId) {
  if (!active || active.sessionId !== sessionId || !streamId) return;
  active.screenShareIds.add(streamId);
  active.speakerStats.delete(streamId);

  const stream = active.subscribedStreams.get(streamId);
  if (stream) {
    const meta = parseConnectionMeta(stream.connection?.data);
    const screenName = `${meta.name || 'Participant'} (Screen)`;
    active.streamMeta.set(streamId, {
      streamId,
      connectionId: stream.connection.connectionId,
      name: screenName,
      isScreenShare: true,
    });
    active.compositor.addStream({
      streamId,
      connectionId: stream.connection.connectionId,
      name: screenName,
      isScreenShare: true,
    });
  }
}

export async function updateConnectorConfig(
  sessionId,
  { wakeWord, robotVoice, modelPreference, action }
) {
  if (!active || active.sessionId !== sessionId) return null;

  if (typeof wakeWord === 'string' && wakeWord.trim()) {
    active.wakeWord = wakeWord.trim();
  }
  if (typeof robotVoice === 'boolean') {
    active.robotVoice = robotVoice;
  }

  let switchedModelWhileAwake = false;
  if (typeof modelPreference === 'string' && VALID_MODEL_PREFS.includes(modelPreference)) {
    const prevPref = active.modelPreference;
    active.modelPreference = modelPreference;

    if (
      active.liveSession &&
      modelPreference !== 'auto' &&
      active.activeModel !== modelPreference &&
      prevPref !== modelPreference
    ) {
      switchedModelWhileAwake = true;
      await putToSleep(active, `Switching to ${modelPreference}`);
      await wakeGeminiLive(active, {
        reason: 'Manual mode switch',
        model: modelPreference,
        routingMeta: { source: 'manual' },
        triggeredBy: 'manual',
      });
    }
  }

  if (!switchedModelWhileAwake) {
    if (action === 'wake' && active.agentState === 'SLEEPING') {
      await wakeGeminiLive(active, { reason: 'Manual wake button', triggeredBy: 'manual' });
    } else if (action === 'sleep' && active.agentState !== 'SLEEPING') {
      await putToSleep(active, 'Manual sleep button');
    } else {
      await emitSignal(active.sessionId, 'agent_state', buildAgentStatePayload(active));
    }
  }

  return getConnectorStatus(sessionId);
}

function cleanupContext(ctx) {
  if (!ctx) return;
  clearInterval(ctx.kaomojiTimer);
  clearInterval(ctx.wakeFrameTimer);
  clearInterval(ctx.wakeTimer);
  clearInterval(ctx.liveVideoTimer);
  clearTimeout(ctx.liveAudioPumpTimer);
  clearInterval(ctx.silenceTimer);
  clearTimeout(ctx.duplexSidecarTimer);
  clearTimeout(ctx.captionEmitTimer);
  ctx.rollingCaptions.reset();
  ctx.duplexPendingUtterances = [];
  ctx.streamMeta.clear();
  ctx.speakerStats.clear();
  ctx.liveAudioQueue = Buffer.alloc(0);
  ctx.wakingAudioChunks = [];
  ctx.wakeAudioChunks = [];
  ctx.wakeAudioBytes = 0;

  if (ctx.liveSession) {
    const old = ctx.liveSession;
    ctx.liveSession = null;
    old.close().catch(() => {});
  }
  for (const pending of ctx.pendingToolCalls.values()) {
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, error: 'Connector disconnected' });
  }
  ctx.pendingToolCalls.clear();
  if (active === ctx) active = null;
}

export async function stopConnector(sessionId) {
  if (!active || active.sessionId !== sessionId) return false;
  await stopAllConnectors();
  return true;
}

export async function stopAllConnectors() {
  const ctx = active;
  cleanupContext(ctx);

  try {
    if (ctx && client.isConnected()) {
      for (const stream of ctx.subscribedStreams.values()) {
        try {
          await client.unsubscribe(stream);
        } catch {
          // Ignore already-dropped streams
        }
      }
    }
  } catch (err) {
    console.error('[Connector] Unsubscribe cleanup error:', err.message);
  }

  try {
    if (client.isPublishing()) {
      await client.unpublish();
    }
  } catch (err) {
    console.error('[Connector] Unpublish error:', err.message);
  }

  try {
    if (client.isConnected()) {
      await client.disconnect();
      console.log('[Connector] Disconnected cleanly.');
    }
  } catch (err) {
    console.error('[Connector] Disconnect error:', err.message);
  }

  return true;
}