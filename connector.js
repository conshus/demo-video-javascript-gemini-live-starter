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

const SILENCE_SLEEP_MS = 20_000;
const WAKE_POLL_INTERVAL_MS = 2500;
const WAKE_AUDIO_RMS_THRESHOLD = 0.018;
const POLL_TURN_DURATION_MS = 5500;

let active = null;
let signalSender = null; // Injected by server.js -> (sessionId, type, payload) => Promise<void>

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

export function getConnectorStatus(sessionId) {
  if (!active || active.sessionId !== sessionId) {
    return { active: false, state: 'OFFLINE' };
  }
  return {
    active: true,
    state: active.agentState,
    wakeWord: active.wakeWord,
    robotVoice: active.robotVoice,
  };
}

export async function startConnector({
  applicationId,
  sessionId,
  token,
  wakeWord = 'Hey Vonny',
  robotVoice = false,
}) {
  if (active && active.sessionId === sessionId && client.isConnected()) {
    active.wakeWord = wakeWord;
    active.robotVoice = Boolean(robotVoice);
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
    agentState: 'SLEEPING',
    statusLabel: '',
    readyForAudio: false,
    publisher: null,
    subscribedStreams: new Map(), // streamId -> Stream
    screenShareIds: new Set(),
    compositor,
    kaomoji,
    robotPhaseRef: { phase: 0 },
    currentAudioLevel: 0,
    liveSession: null,
    lastActivityAt: Date.now(),

    // System 1 wake-gate ring buffer (~2.5s of 16kHz PCM)
    wakeAudioChunks: [],
    wakeAudioBytes: 0,
    wakeCheckInFlight: false,
    lastVisualOnlyCheckAt: 0,

    // Pending browser WebMCP tool calls waiting for /api/webmcp/result
    pendingToolCalls: new Map(), // callId -> { resolve, timer }

    // Turn-by-turn poll capture state
    pollCapture: null, // { connectionId, audioChunks: [], sampleRate, channels, manualVoteResolve }

    // Interval handles
    kaomojiTimer: null,
    wakeTimer: null,
    liveVideoTimer: null,
    silenceTimer: null,
  };

  active = ctx;

  function setAgentState(nextState, label = '') {
    ctx.agentState = nextState;
    ctx.statusLabel = label;
    emitSignal(ctx.sessionId, 'agent_state', {
      state: nextState,
      label,
      wakeWord: ctx.wakeWord,
      robotVoice: ctx.robotVoice,
    });
  }

  // Push animated Kaomoji YUV420P frames at 15 FPS
  function startKaomojiLoop() {
    ctx.kaomojiTimer = setInterval(() => {
      if (!client.isPublishing() || active !== ctx) return;
      ctx.currentAudioLevel *= 0.82;
      const frameBuf = ctx.kaomoji.renderFrame({
        state: ctx.agentState,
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

  // System 1 Sleep Gate Loop (Decisions API)
  function startWakeGateLoop() {
    ctx.wakeTimer = setInterval(async () => {
      if (active !== ctx || ctx.agentState !== 'SLEEPING' || ctx.wakeCheckInFlight) return;

      const now = Date.now();
      const rawPcm = ctx.wakeAudioChunks.length > 0 ? Buffer.concat(ctx.wakeAudioChunks) : null;
      ctx.wakeAudioChunks = [];
      ctx.wakeAudioBytes = 0;

      const hasSpeech = rawPcm && computePcm16Rms(rawPcm) >= WAKE_AUDIO_RMS_THRESHOLD;
      const dueForVisualCheck = now - ctx.lastVisualOnlyCheckAt >= 4500;

      if (!hasSpeech && !dueForVisualCheck) return;
      if (!hasSpeech) ctx.lastVisualOnlyCheckAt = now;

      const jpegBuffer = ctx.compositor.buildCompositeJpeg(320, 240, 65);
      const wavBuffer = hasSpeech ? pcm16ToWav(rawPcm, IN_SAMPLE_RATE, CHANNELS) : null;
      if (!jpegBuffer && !wavBuffer) return;

      ctx.wakeCheckInFlight = true;
      try {
        const verdict = await checkWakeGate({
          wavBuffer,
          jpegBuffer,
          wakeWord: ctx.wakeWord,
          openTasks: getOpenTasks(ctx.sessionId),
          timerRunning: isTimerRunning(ctx.sessionId),
        });

        if (active !== ctx || ctx.agentState !== 'SLEEPING') return;

        if (verdict.quickAction) {
          console.log(`[System 1] Instant WebMCP action:`, verdict.quickAction);
          await runQuickSystemOneAction(ctx, verdict.quickAction);
        } else if (verdict.shouldWake) {
          console.log(`[System 1] Waking Gemini Live — ${verdict.reason}`, verdict.scores);
          await wakeGeminiLive(ctx, verdict.reason);
        }
      } catch (err) {
        console.error('[System 1] Decisions API wake check error:', err.message);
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

        const isScreenShare = ctx.screenShareIds.has(stream.streamId) || Boolean(meta.isScreenShare);
        ctx.compositor.addStream({
          streamId: stream.streamId,
          connectionId: stream.connection.connectionId,
          name: meta.name || 'Participant',
          isScreenShare,
        });

        console.log(`[Connector] Subscribing to ${meta.name} (${stream.streamId})`);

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
              // Copy immediately — native buffer is only valid inside this callback
              const copy = Buffer.from(audioData.data);
              ctx.compositor.updateAudioActivity(stream.streamId, copy);

              // If this participant currently has the floor in an accessible poll, record isolated audio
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
              ctx.compositor.removeStream(stream.streamId);
            },
          });
        } catch (err) {
          console.error('[Connector] Subscribe failed:', err);
          ctx.subscribedStreams.delete(stream.streamId);
          ctx.compositor.removeStream(stream.streamId);
        }
      },

      onStreamDropped: (session, stream) => {
        ctx.subscribedStreams.delete(stream.streamId);
        ctx.screenShareIds.delete(stream.streamId);
        ctx.compositor.removeStream(stream.streamId);
      },

      // Session-wide 16kHz mixed audio from all subscribed human participants
      onAudioData: (session, audioData) => {
        const copy = Buffer.from(audioData.data);

        if (ctx.agentState === 'SLEEPING') {
          ctx.wakeAudioChunks.push(copy);
          ctx.wakeAudioBytes += copy.byteLength;
          // Keep at most ~3 seconds (96,000 bytes at 16kHz mono PCM16)
          while (ctx.wakeAudioBytes > 96_000 && ctx.wakeAudioChunks.length > 1) {
            const removed = ctx.wakeAudioChunks.shift();
            ctx.wakeAudioBytes -= removed.byteLength;
          }
          return;
        }

        // Pause forwarding room audio while Vonny is researching or running a Decisions API poll
        if (ctx.agentState === 'RESEARCHING' || ctx.agentState === 'POLLING') {
          return;
        }

        if (ctx.liveSession) {
          const rms = computePcm16Rms(copy);
          if (rms >= WAKE_AUDIO_RMS_THRESHOLD) {
            ctx.lastActivityAt = Date.now();
            if (ctx.agentState === 'LISTENING') {
              ctx.currentAudioLevel = Math.min(1, rms * 5);
            }
          }
          ctx.liveSession.sendAudio(copy);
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

    console.log(`[Connector] Vonny joined session ${sessionId} (SLEEPING / System 1 active)`);
    return getConnectorStatus(sessionId);
  } catch (err) {
    await stopAllConnectors();
    throw err;
  }
}

/**
 * Executes a System 1 quick action directly via Vonage Signaling + Board Store
 * without waking Gemini Live.
 */
async function runQuickSystemOneAction(ctx, quickAction) {
  const { tool, args } = quickAction;
  const callId = crypto.randomBytes(4).toString('hex');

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
    source: 'decisions-api',
  });

  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'System 1 (Decisions API)',
    text: `Ran "${tool}" directly while Vonny stayed asleep.`,
  });
}

/**
 * Transitions Vonny from SLEEPING -> LISTENING and opens Gemini 4 Live.
 */
export async function wakeGeminiLive(ctx = active, reason = 'Manual wake') {
  if (!ctx || ctx.liveSession) return;

  ctx.lastActivityAt = Date.now();
  ctx.agentState = 'LISTENING';
  ctx.statusLabel = reason.toUpperCase().slice(0, 32);

  await emitSignal(ctx.sessionId, 'agent_state', {
    state: 'LISTENING',
    label: reason,
    wakeWord: ctx.wakeWord,
    robotVoice: ctx.robotVoice,
  });

  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'System',
    text: `Vonny woke up (${reason}).`,
  });

  const webMcpDeclarations = getSessionWebMcpTools(ctx.sessionId);

  try {
    ctx.liveSession = await createLiveAgentSession({
      wakeWord: ctx.wakeWord,
      webMcpDeclarations,

      onAudioChunk: (pcm24kBuf) => {
        if (!ctx.readyForAudio || !client.isPublishing() || active !== ctx) return;
        // Guarantee even byte length for 16-bit PCM
        const evenLen = pcm24kBuf.byteLength - (pcm24kBuf.byteLength % 2);
        if (evenLen <= 0) return;

        const rawSlice = evenLen === pcm24kBuf.byteLength ? pcm24kBuf : pcm24kBuf.subarray(0, evenLen);
        const finalBuf = ctx.robotVoice
          ? applyRobotVoice(rawSlice, OUT_SAMPLE_RATE, ctx.robotPhaseRef)
          : rawSlice;

        ctx.lastActivityAt = Date.now();
        ctx.currentAudioLevel = Math.min(1, computePcm16Rms(finalBuf) * 4.5);

        if (ctx.agentState !== 'SPEAKING' && ctx.agentState !== 'RESEARCHING' && ctx.agentState !== 'POLLING') {
          ctx.agentState = 'SPEAKING';
          ctx.statusLabel = 'SPEAKING';
          emitSignal(ctx.sessionId, 'agent_state', {
            state: 'SPEAKING',
            label: 'Speaking',
            wakeWord: ctx.wakeWord,
            robotVoice: ctx.robotVoice,
          });
        }

        client.addAudio({
          data: finalBuf,
          sampleRate: OUT_SAMPLE_RATE,
          numberOfChannels: CHANNELS,
          numberOfFrames: finalBuf.byteLength >> 1,
        });
      },

      onInterrupted: () => {
        // Instant barge-in: clear queued outbound speech buffers
        if (client.isConnected()) {
          client.clearMediaBuffers();
        }
        ctx.lastActivityAt = Date.now();
        if (ctx.agentState === 'SPEAKING') {
          ctx.agentState = 'LISTENING';
          ctx.statusLabel = 'LISTENING...';
          emitSignal(ctx.sessionId, 'agent_state', {
            state: 'LISTENING',
            label: 'Interrupted — listening',
            wakeWord: ctx.wakeWord,
            robotVoice: ctx.robotVoice,
          });
        }
      },

      onTurnComplete: () => {
        ctx.lastActivityAt = Date.now();
        if (ctx.agentState === 'SPEAKING') {
          ctx.agentState = 'LISTENING';
          ctx.statusLabel = 'LISTENING...';
          emitSignal(ctx.sessionId, 'agent_state', {
            state: 'LISTENING',
            label: 'Listening',
            wakeWord: ctx.wakeWord,
            robotVoice: ctx.robotVoice,
          });
        }
      },

      onTranscript: (entry) => {
        emitSignal(ctx.sessionId, 'transcript', entry);
      },

      onToolCall: async (functionCalls) => {
        await handleLiveToolCalls(ctx, functionCalls);
      },

      onClose: () => {
        ctx.liveSession = null;
        if (ctx.agentState !== 'SLEEPING' && ctx.agentState !== 'POLLING') {
          putToSleep(ctx, 'Live session closed');
        }
      },

      onError: (err) => {
        emitSignal(ctx.sessionId, 'transcript', {
          speaker: 'System',
          text: `Gemini Live error: ${err.message || err}`,
        });
      },
    });

    // Stream composited 640x480 vision frames at 1 FPS while awake
    ctx.liveVideoTimer = setInterval(() => {
      if (!ctx.liveSession || ctx.agentState === 'RESEARCHING' || ctx.agentState === 'POLLING') return;
      const jpegBuf = ctx.compositor.buildCompositeJpeg(VIDEO_W, VIDEO_H, 75);
      if (jpegBuf) {
        ctx.liveSession.sendVideo(jpegBuf);
      }
    }, 1000);

    // Auto-sleep after 20 seconds of room + agent silence
    ctx.silenceTimer = setInterval(() => {
      if (!ctx.liveSession) return;
      if (ctx.agentState === 'RESEARCHING' || ctx.agentState === 'POLLING' || ctx.agentState === 'SPEAKING') {
        ctx.lastActivityAt = Date.now();
        return;
      }
      if (Date.now() - ctx.lastActivityAt >= SILENCE_SLEEP_MS) {
        putToSleep(ctx, 'Idle timeout (20s silence)');
      }
    }, 2000);

    // Nudge Vonny to acknowledge waking up concisely
    ctx.liveSession.sendText(
      `You were just woken up (${reason}). Give a quick, friendly 1-sentence greeting like "Hey, I'm here—how can I help?"`
    );
  } catch (err) {
    console.error('[Connector] Failed to open Gemini Live:', err);
    await putToSleep(ctx, 'Could not connect to Gemini Live');
  }
}

export async function putToSleep(ctx = active, reason = 'Sleeping') {
  if (!ctx) return;

  if (ctx.liveVideoTimer) {
    clearInterval(ctx.liveVideoTimer);
    ctx.liveVideoTimer = null;
  }
  if (ctx.silenceTimer) {
    clearInterval(ctx.silenceTimer);
    ctx.silenceTimer = null;
  }
  if (ctx.liveSession) {
    const oldSession = ctx.liveSession;
    ctx.liveSession = null;
    oldSession.close();
  }

  ctx.agentState = 'SLEEPING';
  ctx.statusLabel = `SAY "${ctx.wakeWord.toUpperCase()}" OR WAVE`;

  await emitSignal(ctx.sessionId, 'agent_state', {
    state: 'SLEEPING',
    label: reason,
    wakeWord: ctx.wakeWord,
    robotVoice: ctx.robotVoice,
  });

  await emitSignal(ctx.sessionId, 'transcript', {
    speaker: 'System',
    text: `Vonny went to sleep (${reason}).`,
  });
}

/**
 * Handles tool calls emitted by Gemini 4 Live:
 * - Built-in `go_to_sleep`
 * - Built-in `deep_research` (pauses room mic/video while researching)
 * - WebMCP board tools bridged to the browser via Vonage Video Signaling
 */
async function handleLiveToolCalls(ctx, functionCalls) {
  const functionResponses = [];

  for (const fc of functionCalls) {
    const name = fc.name;
    const args = fc.args || {};
    console.log(`[Gemini Live] Tool call: ${name}`, args);

    if (name === 'go_to_sleep') {
      functionResponses.push({
        id: fc.id,
        name,
        response: { status: 'going_to_sleep', message: 'Returning to low-cost sleep mode.' },
      });
      // Give Vonny ~2.5s to finish any spoken farewell before closing the WebSocket
      setTimeout(() => {
        if (active === ctx && ctx.liveSession) {
          putToSleep(ctx, args.farewell || 'User dismissed Vonny');
        }
      }, 2500);
      continue;
    }

    if (name === 'deep_research') {
      // Switch to RESEARCHING mode: pauses forwarding room audio/video to Gemini Live
      ctx.agentState = 'RESEARCHING';
      ctx.statusLabel = 'RESEARCHING (MIC PAUSED)';
      await emitSignal(ctx.sessionId, 'agent_state', {
        state: 'RESEARCHING',
        label: `Researching: ${String(args.query || '').slice(0, 50)}`,
        wakeWord: ctx.wakeWord,
        robotVoice: ctx.robotVoice,
      });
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
            source: 'vonny-research',
          });
          await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
        }

        ctx.agentState = 'LISTENING';
        ctx.statusLabel = 'DELIVERING ANSWER...';
        ctx.lastActivityAt = Date.now();
        await emitSignal(ctx.sessionId, 'agent_state', {
          state: 'LISTENING',
          label: 'Research complete',
          wakeWord: ctx.wakeWord,
          robotVoice: ctx.robotVoice,
        });

        functionResponses.push({
          id: fc.id,
          name,
          response: {
            summary: research.answer,
            groundedWithSearch: research.grounded,
            pinnedToBoard: Boolean(args.pin_to_board),
          },
        });
      } catch (err) {
        ctx.agentState = 'LISTENING';
        functionResponses.push({
          id: fc.id,
          name,
          response: { error: `Research failed: ${err.message}` },
        });
      }
      continue;
    }

    // Bridge WebMCP tool to the browser via Vonage Video Signaling
    const result = await bridgeWebMcpToolCall(ctx, name, args);
    functionResponses.push({
      id: fc.id,
      name,
      response: result,
    });
  }

  if (ctx.liveSession && functionResponses.length > 0) {
    ctx.liveSession.sendToolResponse(functionResponses);
  }
}

/**
 * Persists server-side board state, signals the browser to execute the WebMCP tool visibly,
 * and launches turn-by-turn Decisions API polling when `launch_poll` is called.
 */
async function bridgeWebMcpToolCall(ctx, tool, args) {
  const callId = crypto.randomBytes(4).toString('hex');

  // Tools that mutate server state immediately so companion /board.html stays authoritative
  if (tool === 'add_sticky_note') {
    const item = addBoardItem(ctx.sessionId, {
      type: args.type === 'task' ? 'task' : 'note',
      text: args.text,
      assignee: args.assignee,
      source: 'vonny',
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', { callId, tool, args, source: 'gemini-live' });
    return item ? { ok: true, item } : { ok: false, error: 'Empty note text' };
  }

  if (tool === 'complete_action_item') {
    const updated = toggleOrCompleteItem(ctx.sessionId, {
      id: args.id,
      query: args.query,
      completed: true,
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', { callId, tool, args, source: 'gemini-live' });
    return updated ? { ok: true, completedItem: updated.text } : { ok: false, error: 'Matching item not found' };
  }

  if (tool === 'start_countdown_timer') {
    const timer = startBoardTimer(ctx.sessionId, {
      durationSeconds: args.duration_seconds ?? args.durationSeconds ?? 60,
      label: args.label || 'Meeting Timer',
    });
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', { callId, tool, args, source: 'gemini-live' });
    return { ok: true, timer };
  }

  if (tool === 'stop_timer') {
    stopBoardTimer(ctx.sessionId);
    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
    await emitSignal(ctx.sessionId, 'webmcp_call', { callId, tool, args, source: 'gemini-live' });
    return { ok: true, message: 'Timer stopped.' };
  }

  if (tool === 'launch_poll') {
    try {
      const poll = createBoardPoll(ctx.sessionId, {
        question: args.question,
        options: args.options,
      });
      await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
      await emitSignal(ctx.sessionId, 'webmcp_call', { callId, tool, args, source: 'gemini-live' });

      // Kick off accessible turn-by-turn Decisions API voting asynchronously after Vonny announces it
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

  // Client-executed media tool (e.g., capture_board_photo via publisher/subscriber.getImgData())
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
    source: 'gemini-live',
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
 * Accessible Turn-by-Turn Multimodal Poll (Decisions API only):
 * Prompts each human participant one at a time, captures isolated voice + camera snapshots,
 * accepts manual click-to-vote as an instant accessible override, and tallies votes cleanly.
 */
export async function runAccessiblePoll(ctx = active, poll) {
  if (!ctx || !poll) return;

  const previousState = ctx.liveSession ? 'LISTENING' : 'SLEEPING';
  ctx.agentState = 'POLLING';
  ctx.statusLabel = 'TURN-BY-TURN VOTING';

  await emitSignal(ctx.sessionId, 'agent_state', {
    state: 'POLLING',
    label: `Poll: ${poll.question}`,
    wakeWord: ctx.wakeWord,
    robotVoice: ctx.robotVoice,
  });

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

    // Capture two video snapshots during the turn (1.8s and 3.8s) unless user clicks early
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
            method: hasSpeech && snapshots.length ? 'voice+gesture' : hasSpeech ? 'voice' : 'gesture',
            confidence: result.confidence,
          });
        }
      } catch (err) {
        console.error(`[Poll] Decisions API vote classification failed for ${voter.name}:`, err.message);
      }
    }

    await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));
  }

  closeBoardPoll(ctx.sessionId);
  await emitSignal(ctx.sessionId, 'poll_turn', { pollId: poll.id, finished: true });
  await emitSignal(ctx.sessionId, 'board_update', getBoardSnapshot(ctx.sessionId));

  ctx.agentState = ctx.liveSession ? 'LISTENING' : 'SLEEPING';
  ctx.statusLabel = ctx.liveSession ? 'POLL COMPLETE' : `SAY "${ctx.wakeWord.toUpperCase()}" OR WAVE`;
  ctx.lastActivityAt = Date.now();

  await emitSignal(ctx.sessionId, 'agent_state', {
    state: ctx.agentState,
    label: 'Poll complete',
    wakeWord: ctx.wakeWord,
    robotVoice: ctx.robotVoice,
  });

  if (ctx.liveSession) {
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
  // If already tracked in compositor, re-flag it as a screenshare
  const stream = active.subscribedStreams.get(streamId);
  if (stream) {
    const meta = parseConnectionMeta(stream.connection?.data);
    active.compositor.addStream({
      streamId,
      connectionId: stream.connection.connectionId,
      name: `${meta.name || 'Participant'} (Screen)`,
      isScreenShare: true,
    });
  }
}

export async function updateConnectorConfig(sessionId, { wakeWord, robotVoice, action }) {
  if (!active || active.sessionId !== sessionId) return null;

  if (typeof wakeWord === 'string' && wakeWord.trim()) {
    active.wakeWord = wakeWord.trim();
  }
  if (typeof robotVoice === 'boolean') {
    active.robotVoice = robotVoice;
  }

  if (action === 'wake' && active.agentState === 'SLEEPING') {
    await wakeGeminiLive(active, 'Manual wake button');
  } else if (action === 'sleep' && active.agentState !== 'SLEEPING') {
    await putToSleep(active, 'Manual sleep button');
  } else {
    await emitSignal(active.sessionId, 'agent_state', {
      state: active.agentState,
      label: active.statusLabel,
      wakeWord: active.wakeWord,
      robotVoice: active.robotVoice,
    });
  }

  return getConnectorStatus(sessionId);
}

function cleanupContext(ctx) {
  if (!ctx) return;
  clearInterval(ctx.kaomojiTimer);
  clearInterval(ctx.wakeTimer);
  clearInterval(ctx.liveVideoTimer);
  clearInterval(ctx.silenceTimer);
  if (ctx.liveSession) {
    ctx.liveSession.close();
    ctx.liveSession = null;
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