import { GoogleGenAI } from '@google/genai';

const PARTNER_HEADER = 'vonage-video-connector/1.1.0';
const DECISIONS_MODEL = 'gemini-decision-2';

// Both models are available on Free and Paid API tiers
const SIDECAR_EXTRACT_MODELS = [
  { name: 'gemini-3.5-flash-lite', thinkingLevel: null }, // Defaults to 'minimal' (fastest)
  { name: 'gemini-4-hydrogen', thinkingLevel: 'LOW' },
];

const RESEARCH_MODELS = [
  { name: 'gemini-4-hydrogen', thinkingLevel: 'LOW' },
  { name: 'gemini-3.5-flash-lite', thinkingLevel: 'LOW' },
];

function createClient() {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    apiVersion: 'v1beta',
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'x-goog-api-client': PARTNER_HEADER,
      },
    },
  });
}

function withTimeout(promise, ms, label = 'Gemini request') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Normalizes JSON Schema types to lowercase for Live Interactions API tool declarations.
 */
function normalizeJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return undefined;
  const out = {};

  if (schema.type) out.type = String(schema.type).toLowerCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.required) out.required = schema.required;

  if (schema.properties) {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = normalizeJsonSchema(v);
    }
  }
  if (schema.items) {
    out.items = normalizeJsonSchema(schema.items);
  }

  return out;
}

/**
 * Converts JSON Schema types to uppercase for standard generateContent functionDeclarations.
 */
function toUpperGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return undefined;
  const out = {};

  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.required) out.required = schema.required;

  if (schema.properties) {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toUpperGeminiSchema(v);
    }
  }
  if (schema.items) {
    out.items = toUpperGeminiSchema(schema.items);
  }

  return out;
}

/**
 * System 1 Sleep Gate & Live Model Router (Gemini Decisions API v2).
 */
export async function checkWakeGate({
  wavBuffer = null,
  jpegBuffers = [],
  wakeWord = 'Hey Vonny',
  openTasks = [],
  timerRunning = false,
  hasActiveScreenShare = false,
}) {
  const ai = createClient();
  const input = [];

  for (const buf of jpegBuffers) {
    if (!buf) continue;
    input.push({
      type: 'image',
      data: buf.toString('base64'),
      mime_type: 'image/jpeg',
      resolution: 'low',
    });
  }

  if (wavBuffer) {
    input.push({
      type: 'audio',
      data: wavBuffer.toString('base64'),
      mime_type: 'audio/wav',
    });
  }

  if (input.length === 0) {
    return {
      shouldWake: false,
      quickAction: null,
      triggeredBy: null,
      selectedModel: 'gemini-live-1',
      routingConfidence: 0,
      reason: null,
      scores: {},
    };
  }

  const actionCriteria = {
    none: 'No instant board command was spoken, or the request needs full conversation / free-form text (writing a new note, brainstorming, or answering a question).',
    capture_board_photo:
      'Someone explicitly asked to take a photo, screenshot, or save what is on camera/screen to the board (e.g., "save this to the board", "snap a photo").',
  };

  if (timerRunning) {
    actionCriteria.stop_timer =
      'Someone explicitly asked to stop, cancel, or clear the running countdown timer.';
  }

  for (const task of openTasks.slice(0, 8)) {
    actionCriteria[`complete_task__${task.id}`] =
      `Someone explicitly asked to mark this specific task as done or complete: "${task.text}".`;
  }

  const result = await ai.decisions.create({
    model: DECISIONS_MODEL,
    input,
    questions: {
      wake_word_spoken: {
        type: 'noul',
        instructions: `Did someone in the audio say the wake phrase "${wakeWord}" (or a close phonetic match) to address the AI assistant?`,
        criteria: {
          true_description: `The speaker clearly said "${wakeWord}" or directly summoned the assistant by that name (with or without a follow-up request right after it).`,
          false_description: 'Normal meeting conversation, silence, background noise, or unrelated words.',
        },
      },
      hand_gesture_wake: {
        type: 'noul',
        instructions:
          "Across these sequential webcam frames (about 0.65s apart), is someone intentionally waving a hand or holding an open hand up toward the camera to get the AI assistant's attention?",
        criteria: {
          true_description: 'A person waves their hand or raises an open palm clearly toward the lens in one or more frames.',
          false_description:
            'Normal posture, resting chin on hand, typing, scratching face, gesturing casually while talking, or no person visible.',
        },
      },
      quick_action: {
        type: 'choice',
        instructions:
          'Did someone issue a direct command matching one of these instant board actions that requires no spoken reply?',
        criteria: actionCriteria,
      },
      live_mode: {
        type: 'choice',
        instructions:
          'If the user is waking the AI assistant, which interaction mode best fits their request and visual context?',
        criteria: {
          assistant:
            'Structured command, quick factual question, board/tool task (notes, tasks, timer, poll), or non-English speech.',
          duplex:
            'Open-ended brainstorming, live debate, pitch critique, sketching/whiteboard collaboration, or free-flowing creative riffing in English.',
          unclear:
            'Only a bare wake word or silent hand wave with no specific task or topic stated yet.',
        },
      },
    },
  });

  const wakeAudio = result.answers?.wake_word_spoken?.noul ?? 0;
  const wakeGesture = result.answers?.hand_gesture_wake?.noul ?? 0;
  const qa = result.answers?.quick_action;
  const modeAnswer = result.answers?.live_mode;

  let selectedModel = 'gemini-live-1';
  let routingConfidence = modeAnswer?.confidence ?? 0;

  if (modeAnswer && modeAnswer.choice === 'duplex' && modeAnswer.confidence >= 0.72) {
    selectedModel = 'gemini-live-duplex-1';
  } else if (modeAnswer && modeAnswer.choice === 'unclear' && hasActiveScreenShare) {
    selectedModel = 'gemini-live-duplex-1';
  }

  const scores = {
    wakeAudio: Number(wakeAudio.toFixed(3)),
    wakeGesture: Number(wakeGesture.toFixed(3)),
    liveMode: modeAnswer?.choice ?? 'unclear',
    liveModeConf: Number(routingConfidence.toFixed(3)),
  };

  if (wakeAudio >= 0.72) {
    return {
      shouldWake: true,
      quickAction: null,
      triggeredBy: 'voice',
      selectedModel,
      routingConfidence,
      reason: `Wake word "${wakeWord}" detected`,
      scores,
    };
  }

  if (qa && qa.choice !== 'none' && qa.confidence >= 0.85) {
    let quickAction = null;
    if (qa.choice === 'capture_board_photo') {
      quickAction = { tool: 'capture_board_photo', args: { caption: 'Board Snapshot' } };
    } else if (qa.choice === 'stop_timer') {
      quickAction = { tool: 'stop_timer', args: {} };
    } else if (qa.choice.startsWith('complete_task__')) {
      const taskId = qa.choice.replace('complete_task__', '');
      quickAction = { tool: 'complete_action_item', args: { id: taskId } };
    }

    if (quickAction) {
      return {
        shouldWake: false,
        quickAction,
        triggeredBy: 'quick-action',
        selectedModel,
        routingConfidence,
        reason: `System 1 instant action: ${quickAction.tool}`,
        scores: { ...scores, quickActionConf: Number(qa.confidence.toFixed(3)) },
      };
    }
  }

  if (wakeGesture >= 0.72) {
    return {
      shouldWake: true,
      quickAction: null,
      triggeredBy: 'gesture',
      selectedModel,
      routingConfidence,
      reason: 'Hand raise / wave gesture detected',
      scores,
    };
  }

  return {
    shouldWake: false,
    quickAction: null,
    triggeredBy: null,
    selectedModel,
    routingConfidence,
    reason: null,
    scores,
  };
}

/**
 * Duplex 1 Transcript Sidecar Router (Gemini Decisions API v2):
 * Runs on finalized user utterances (~120ms, 0 output tokens) and is never blocked by slower tool calls.
 */
export async function classifyDuplexSidecarIntent({
  utterance,
  openTasks = [],
  timerRunning = false,
}) {
  const text = String(utterance || '').trim();
  if (!text) return { intent: 'none', confidence: 1, probabilities: {} };

  const ai = createClient();

  const criteria = {
    none: 'Normal brainstorming, discussion, questions, backchanneling ("yeah", "got it"), or visual feedback—no sleep dismissal and no board or research command.',
    go_to_sleep:
      'The user is dismissing the AI assistant or ending its active turn (e.g., "thanks", "thanks, that\'s it", "that\'ll be it, thanks", "that\'s all for now", "go to sleep", "we\'re all set", "bye Vonny", "you can sleep now").',
    capture_board_photo:
      'The user explicitly asked to snap a photo, take a screenshot, or save what is on camera/screen to the board.',
    board_tool:
      'The user explicitly asked to add a sticky note or action item to the board, check off a task, start a countdown timer, or launch a meeting poll.',
    deep_research:
      'The user explicitly asked for deep research, web lookup, or fact-checking to be researched and pinned to the board.',
    switch_to_assistant:
      'The user explicitly asked to switch out of Duplex mode into structured Assistant / Live 1 mode.',
  };

  if (timerRunning) {
    criteria.stop_timer = 'The user explicitly asked to stop, cancel, or clear the running timer.';
  }

  for (const task of openTasks.slice(0, 8)) {
    criteria[`complete_task__${task.id}`] =
      `The user explicitly asked to mark this specific task complete/done: "${task.text}".`;
  }

  const result = await withTimeout(
    ai.decisions.create({
      model: DECISIONS_MODEL,
      input: text,
      questions: {
        intent: {
          type: 'choice',
          instructions:
            'During an active full-duplex meeting session, did the speaker explicitly issue a sleep dismissal or board/research command?',
          criteria,
        },
      },
    }),
    5000,
    'Decision 2 sidecar'
  );

  const answer = result.answers?.intent;
  return {
    intent: answer?.choice ?? 'none',
    confidence: answer?.confidence ?? 0,
    probabilities: answer?.probabilities ?? {},
  };
}

/**
 * Duplex 1 Sidecar Argument Extractor:
 * Uses gemini-3.5-flash-lite (minimal thinking, sub-second, Free Tier supported) first,
 * falling back to gemini-4-hydrogen (LOW thinking) if needed.
 */
export async function extractSidecarToolCalls({
  utterance,
  webMcpTools = [],
  openTasks = [],
}) {
  const ai = createClient();

  const declarations = [
    ...webMcpTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: toUpperGeminiSchema(
        t.parameters || t.inputSchema || { type: 'object', properties: {} }
      ),
    })),
    {
      name: 'deep_research',
      description:
        'Run deeper research on a topic or question and pin the summary to the shared meeting board.',
      parameters: {
        type: 'OBJECT',
        properties: {
          query: { type: 'STRING', description: 'The question or topic to research.' },
          include_visual_context: {
            type: 'BOOLEAN',
            description: 'True if the question refers to what is visible on camera or screenshare.',
          },
          pin_to_board: {
            type: 'BOOLEAN',
            description: 'True to pin the findings to the meeting board.',
          },
        },
        required: ['query'],
      },
    },
  ];

  const taskContext =
    openTasks.length > 0
      ? `\nOpen board tasks:\n${openTasks.map((t) => `- [${t.id}] ${t.text}`).join('\n')}`
      : '';

  let lastErr = null;
  for (const { name: modelName, thinkingLevel } of SIDECAR_EXTRACT_MODELS) {
    try {
      const config = {
        systemInstruction:
          'Extract the exact meeting board or deep_research tool call(s) requested by the user. Only call a tool if the user clearly requested it.',
        tools: [{ functionDeclarations: declarations }],
      };
      if (thinkingLevel) {
        config.thinkingConfig = { thinkingLevel };
      }

      const response = await withTimeout(
        ai.models.generateContent({
          model: modelName,
          contents: [
            {
              role: 'user',
              parts: [{ text: `User spoken request during meeting: "${utterance}"${taskContext}` }],
            },
          ],
          config,
        }),
        6500,
        `Sidecar extract (${modelName})`
      );

      const calls = [];
      if (Array.isArray(response.functionCalls) && response.functionCalls.length > 0) {
        for (const fc of response.functionCalls) {
          calls.push({ name: fc.name, args: fc.args || {} });
        }
      } else {
        const parts = response.candidates?.[0]?.content?.parts || [];
        for (const part of parts) {
          if (part.functionCall) {
            calls.push({
              name: part.functionCall.name,
              args: part.functionCall.args || {},
            });
          }
        }
      }

      return calls;
    } catch (err) {
      lastErr = err;
      console.warn(`[Duplex Sidecar] ${modelName} unavailable (${err.message}); trying fallback...`);
    }
  }

  throw lastErr || new Error('All sidecar extraction models unavailable');
}

/**
 * System 1 Accessible Poll Classifier (Gemini Decisions API v2).
 */
export async function classifyPollVote({ wavBuffer, jpegBuffers = [], question, options = [] }) {
  const ai = createClient();
  const input = [
    {
      type: 'text',
      text: `Poll question: "${question}". Options: ${options
        .map((opt, i) => `${i + 1}) ${opt}`)
        .join(', ')}.`,
    },
  ];

  for (const jpegBuf of jpegBuffers) {
    if (!jpegBuf) continue;
    input.push({
      type: 'image',
      data: jpegBuf.toString('base64'),
      mime_type: 'image/jpeg',
      resolution: 'low',
    });
  }

  if (wavBuffer) {
    input.push({
      type: 'audio',
      data: wavBuffer.toString('base64'),
      mime_type: 'audio/wav',
    });
  }

  const criteria = {
    no_vote:
      'The participant did not vote, stayed silent with no finger count shown, or passed/abstained.',
  };

  options.forEach((opt, i) => {
    const num = i + 1;
    criteria[`option_${num}`] =
      `The participant voted for option ${num} ("${opt}") by saying "${num}", saying "option ${num}", saying "${opt}", or holding up ${num} finger(s).`;
  });

  const result = await ai.decisions.create({
    model: DECISIONS_MODEL,
    input,
    questions: {
      vote: {
        type: 'choice',
        instructions:
          'Which poll option did this participant vote for using voice and/or held-up fingers?',
        criteria,
      },
    },
  });

  const answer = result.answers?.vote;
  return {
    choice: answer?.choice ?? 'no_vote',
    confidence: answer?.confidence ?? 0,
    probabilities: answer?.probabilities ?? {},
  };
}

/**
 * Deep Research Worker (Gemini 4 Hydrogen -> Gemini 3.5 Flash-Lite fallback):
 * Runs while Vonny's room microphone is paused so the team can keep talking freely.
 */
export async function runDeepResearch({ query, jpegBuffer = null }) {
  const ai = createClient();
  const parts = [
    {
      text: `Research the following request thoroughly and return a concise, spoken-friendly summary (3-5 sentences max) plus 2-3 crisp key bullet points suitable for a meeting sticky note:\n\n${query}`,
    },
  ];

  if (jpegBuffer) {
    parts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: jpegBuffer.toString('base64'),
      },
    });
  }

  let lastErr = null;
  for (const { name: modelName, thinkingLevel } of RESEARCH_MODELS) {
    const baseConfig = {
      systemInstruction:
        'You are a concise meeting researcher. Deliver accurate, directly actionable findings without filler.',
    };
    if (thinkingLevel) {
      baseConfig.thinkingConfig = { thinkingLevel };
    }

    const baseRequest = {
      model: modelName,
      contents: [{ role: 'user', parts }],
      config: baseConfig,
    };

    try {
      const response = await withTimeout(
        ai.models.generateContent({
          ...baseRequest,
          config: {
            ...baseConfig,
            tools: [{ googleSearch: {} }],
          },
        }),
        14000,
        `Deep research grounded (${modelName})`
      );
      return {
        answer: response.text || 'I finished researching, but found no clear summary.',
        grounded: true,
      };
    } catch (err) {
      console.warn(
        `[Gemini] Grounded research on ${modelName} unavailable (${err.message}); retrying ungrounded...`
      );
      try {
        const fallback = await withTimeout(
          ai.models.generateContent(baseRequest),
          12000,
          `Deep research (${modelName})`
        );
        return {
          answer: fallback.text || 'I finished analyzing your request.',
          grounded: false,
        };
      } catch (innerErr) {
        lastErr = innerErr;
        console.warn(`[Gemini] ${modelName} unavailable (${innerErr.message}); trying next model...`);
      }
    }
  }

  throw lastErr || new Error('Research models temporarily unavailable.');
}

/**
 * System 2 Real-Time Multimodal Agent via Live Interactions API (WebSocket):
 * - `gemini-live-1`: Turn-based assistant with fast inline function calling (`thinking_level: 'minimal'`).
 * - `gemini-live-duplex-1`: Full-duplex audio-visual peer (`thinking_level: 'medium'`, `tools: []`)
 *   paired with the Decision 2 transcript sidecar in `connector.js` for board tools & sleep phrases.
 */
export async function createLiveAgentSession({
  model = 'gemini-live-1',
  wakeWord = 'Hey Vonny',
  wakeReason = 'User summoned Vonny',
  handoffContext = '',
  webMcpTools = [],
  onAudioChunk,
  onAudioStop,
  onToolCall,
  onInterrupted,
  onIdle,
  onTranscriptEvent,
  onUsageUpdate,
  onClose,
  onError,
}) {
  const ai = createClient();
  const isDuplex = model === 'gemini-live-duplex-1';
  const thinkingLevel = isDuplex ? 'medium' : 'minimal';

  const normalizedWebMcp = webMcpTools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: normalizeJsonSchema(
      t.parameters || t.inputSchema || { type: 'object', properties: {} }
    ),
  }));

  const builtInTools = [
    {
      type: 'function',
      name: 'go_to_sleep',
      description:
        'Put yourself back to sleep when users finish talking to you (e.g., they say "thanks", "that\'s it for now", "go to sleep", or "bye Vonny"). Say a brief friendly sign-off first or immediately.',
      parameters: {
        type: 'object',
        properties: {
          farewell: {
            type: 'string',
            description: 'Short reason or farewell note.',
          },
        },
      },
    },
    {
      type: 'function',
      name: 'deep_research',
      description:
        'Use this when someone asks a question that needs live web search, fact-checking, deeper analysis of what is on screen, or wants research findings pinned to the shared meeting board. Tell the room briefly ("Let me look that up—I\'ll pause listening and be right back!") right before calling this tool.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The detailed question or topic to research.',
          },
          include_visual_context: {
            type: 'boolean',
            description: 'True if the research depends on what is currently visible on camera or screenshare.',
          },
          pin_to_board: {
            type: 'boolean',
            description: 'True if the findings should also be pinned as a sticky note on the meeting board.',
          },
        },
        required: ['query'],
      },
    },
    {
      type: 'function',
      name: 'switch_to_duplex_mode',
      description:
        'Switch into full-duplex collaborative brainstorming mode (Gemini Live Duplex 1) when the user asks to brainstorm, riff, debate, or do live visual critique together.',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            description: 'Brief summary of what the team wants to brainstorm or critique.',
          },
        },
      },
    },
  ];

  const tools = isDuplex ? [] : [...normalizedWebMcp, ...builtInTools];

  const handoffNote = handoffContext
    ? `\n- Context carried over right before switching modes: ${handoffContext}`
    : '';

  const systemInstruction = isDuplex
    ? `You are Vonny, an energetic, sharp AI brainstorming collaborator joined directly inside a Vonage Video call in FULL-DUPLEX PEER MODE (Gemini Live Duplex 1).
- Act like a creative teammate who sees the room and screenshare continuously.
- Embrace natural overlapping dialogue, brief backchanneling, and proactive visual reactions when someone holds something up or shares a screen.
- Keep responses punchy and conversational (1-3 sentences) so people can bounce ideas back and forth easily.
- You were just woken up via "${wakeReason}" (wake phrase: "${wakeWord}").${handoffNote}
- An automatic meeting-board sidecar handles sticky notes, action items, photos, timers, polls, and sleep commands in the background. If someone asks to pin something to the board, snap a photo, start a timer, or says "thanks / go to sleep", simply acknowledge naturally in one short phrase (e.g., "Got it, pinning that now!" or "Catch you later!") without stalling or looking for tools.`
    : `You are Vonny, an energetic, helpful AI meeting assistant joined directly inside a Vonage Video call in STRUCTURED ASSISTANT MODE (Gemini Live 1).
- Keep spoken answers crisp and helpful (1-3 sentences) so you never dominate the meeting.
- You were just woken up via "${wakeReason}" (wake phrase: "${wakeWord}").${handoffNote}
- IMPORTANT: Whenever the user asks you to add a sticky note, add/complete an action item, snap a board photo, start/stop a timer, or launch a poll, you MUST actually invoke the matching function tool immediately—never just say you did it without calling the tool.
- If the user already included a request right after saying "${wakeWord}", fulfill it and call the matching tool right away instead of asking "how can I help?".
- If the user asks to shift into open-ended brainstorming, creative riffing, or live pitch critique, call switch_to_duplex_mode.
- For web search or deeper research questions, call deep_research.
- When users say "thanks", "thank you", "that's it for now", "all good", or "go to sleep", say a quick warm goodbye and call go_to_sleep.`;

  const audioConfig = isDuplex
    ? { input_stream: 'audio/pcm;rate=16000' }
    : { input_stream: 'audio/pcm;rate=16000', vad_mode: 'auto' };

  console.log(
    `[Live Interactions] Creating ${model} (thinking=${thinkingLevel}) with ${
      isDuplex ? 'Decision 2 sidecar' : `tools: [${tools.map((t) => t.name).join(', ')}]`
    }`
  );

  const createPayload = {
    model,
    store: false,
    system_instruction: systemInstruction,
    generation_config: {
      thinking_level: thinkingLevel,
      speech_config: [{ voice: 'Fola', language: 'en-US' }],
      audio_config: audioConfig,
    },
    api_version: 'v1beta',
  };

  if (tools.length > 0) {
    createPayload.tools = tools;
  }

  const interaction = await ai.interactions.create(createPayload);
  console.log(`[Live Interactions] Created ${model} interaction ${interaction.id}`);

  let activeSession = await ai.interactions.connect(interaction.id, {
    transport: 'websocket',
    api_version: 'v1beta',
  });

  console.log(`[Live Interactions] WebSocket connected to ${model}`);

  let closing = false;
  let closedNotified = false;

  function notifyClose(reason) {
    if (closedNotified) return;
    closedNotified = true;
    if (onClose) onClose(reason);
  }

  (async () => {
    let session = activeSession;
    try {
      while (!closing) {
        let shouldReconnect = false;

        for await (const event of session.receive()) {
          if (closing) break;
          const etype = event.event_type;

          if (etype === 'output.audio.append' && event.data) {
            if (onAudioChunk) {
              onAudioChunk(Buffer.from(event.data, 'base64'));
            }
          } else if (etype === 'output.audio.stop') {
            if (onAudioStop) onAudioStop();
          } else if (etype === 'output.interrupted') {
            if (onInterrupted) onInterrupted();
          } else if (
            etype === 'output.transcript.start' ||
            etype === 'output.transcript.delta' ||
            etype === 'output.transcript.stop'
          ) {
            if (onTranscriptEvent) {
              onTranscriptEvent({
                event_type: etype,
                transcript_id: event.transcript_id,
                source: event.source ?? 'model',
                transcription_type: event.transcription_type,
                text: event.text ?? '',
              });
            }
          } else if (etype === 'function_call') {
            console.log(`[Live Interactions] function_call: ${event.name}`, event.arguments || {});
            if (onToolCall) {
              Promise.resolve(
                onToolCall({
                  call_id: event.call_id,
                  name: event.name,
                  arguments: event.arguments || {},
                })
              ).catch((err) => {
                console.error(`[Live Interactions] Tool handler error (${event.name}):`, err);
              });
            }
          } else if (etype === 'interaction.status_update') {
            if (event.status === 'idle' && onIdle) {
              onIdle();
            }
            if (event.usage && onUsageUpdate) {
              onUsageUpdate(event.usage);
            }
          } else if (etype === 'interaction.requires_reconnection') {
            console.log(`[Live Interactions] Server requested reconnect for ${interaction.id}`);
            shouldReconnect = true;
            try {
              session.detach();
            } catch {
              // Ignore if already detaching
            }
            break;
          } else if (etype === 'interaction.completed' || etype === 'interaction.cancelled') {
            if (event.usage && onUsageUpdate) {
              onUsageUpdate(event.usage);
            }
            closing = true;
            break;
          } else if (etype === 'error') {
            console.error('[Live Interactions] Server error:', event.error);
            if (onError) onError(new Error(event.error?.message || JSON.stringify(event.error)));
            closing = true;
            break;
          }
        }

        if (!shouldReconnect || closing) break;

        session = await ai.interactions.connect(interaction.id, {
          transport: 'websocket',
          api_version: 'v1beta',
        });
        activeSession = session;
        console.log(`[Live Interactions] Reconnected to ${interaction.id}`);
      }
    } catch (err) {
      if (!closing) {
        console.error('[Live Interactions] Receive loop error:', err);
        if (onError) onError(err);
      }
    } finally {
      activeSession = null;
      notifyClose('Session ended');
    }
  })();

  return {
    model,
    interactionId: interaction.id,
    isDuplex,

    sendAudio(pcm16Buffer) {
      if (closing || !activeSession) return;
      activeSession
        .send({
          event_type: 'input.audio.append',
          data: pcm16Buffer.toString('base64'),
        })
        .catch(() => {});
    },

    sendVideo(jpegBuffer) {
      if (closing || !activeSession) return;
      activeSession
        .send({
          event_type: 'input.video.append',
          mime_type: 'image/jpeg',
          data: jpegBuffer.toString('base64'),
        })
        .catch(() => {});
    },

    sendText(text) {
      if (closing || !activeSession || isDuplex) return;
      activeSession.send(text).catch(() => {});
    },

    sendToolResult({ callId, name, result, isError = false }) {
      if (closing || !activeSession) return;
      activeSession
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: Boolean(isError),
          result: result ?? { ok: true },
        })
        .catch((err) => {
          console.error(`[Live Interactions] Failed sending function_result (${name}):`, err);
        });
    },

    async close() {
      if (closing) return;
      closing = true;
      const sess = activeSession;
      activeSession = null;
      if (!sess) return;

      try {
        await sess.complete();
      } catch {
        try {
          sess.detach();
        } catch {
          // Ignore already-closed transport
        }
      }
    },
  };
}