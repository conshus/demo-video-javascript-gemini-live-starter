import { GoogleGenAI, Modality } from '@google/genai';

const PARTNER_HEADER = 'vonage-video-connector/1.0.0';

function createClient() {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'x-goog-api-client': PARTNER_HEADER,
      },
    },
  });
}

/**
 * System 1 Sleep Gate (Gemini Decisions API):
 * Evaluates a short WAV clip and/or low-res JPEG frame to decide if Vonny should wake up.
 */
export async function checkWakeGate({
  wavBuffer,
  jpegBuffer,
  wakeWord = 'Hey Vonny',
  openTasks = [],       // [{ id, text }] from the session's board store
  timerRunning = false,
}) {
  const ai = createClient();
  const input = [];

  if (jpegBuffer) {
    input.push({
      type: 'image',
      data: jpegBuffer.toString('base64'),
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
    return { shouldWake: false, quickAction: null, reason: null, scores: {} };
  }

  // Build dynamic System 1 WebMCP choices based on live board state
  const actionCriteria = {
    none: 'No quick board command was spoken, or the request needs full conversation / free-form text (like writing a new note or answering a question).',
    capture_board_photo: 'Someone explicitly asked to take a photo, screenshot, or save what is on camera/screen to the board (e.g., "save this to the board", "snap a photo").',
  };

  if (timerRunning) {
    actionCriteria.stop_timer = 'Someone explicitly asked to stop, cancel, or clear the running countdown timer.';
  }

  // Cap at 8 most recent open tasks to keep choice routing sharp
  for (const task of openTasks.slice(0, 8)) {
    actionCriteria[`complete_task__${task.id}`] = `Someone explicitly asked to mark this specific task as done/complete: "${task.text}".`;
  }

  const result = await ai.decisions.create({
    model: 'gemini-decision-2',
    input,
    questions: {
      wake_word_spoken: {
        type: 'noul',
        instructions: `Did someone in the audio say the wake phrase "${wakeWord}" (or a close phonetic match) to address the AI assistant?`,
        criteria: {
          true_description: `The speaker clearly said "${wakeWord}" or directly summoned the assistant by that name.`,
          false_description: 'Normal meeting conversation, silence, background noise, or unrelated words.',
        },
      },
      hand_gesture_wake: {
        type: 'noul',
        instructions: "Is someone in the image intentionally waving at the camera or raising an open hand clearly to get the AI assistant's attention?",
        criteria: {
          true_description: 'A person has their hand clearly raised toward the camera or is waving at the lens.',
          false_description: 'Normal posture, resting chin on hand, typing, gesturing casually while talking, or no person visible.',
        },
      },
      quick_action: {
        type: 'choice',
        instructions: 'Did someone issue a direct command matching one of these instant board actions that requires no spoken reply?',
        criteria: actionCriteria,
      },
    },
  });

  const wakeAudio = result.answers?.wake_word_spoken?.noul ?? 0;
  const wakeGesture = result.answers?.hand_gesture_wake?.noul ?? 0;
  const qa = result.answers?.quick_action;

  // High confidence threshold (0.85) prevents false triggers during normal chatter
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
        reason: `System 1 instant action: ${quickAction.tool}`,
        scores: { wakeAudio, wakeGesture, quickActionConfidence: qa.confidence },
      };
    }
  }

  if (wakeAudio >= 0.72) {
    return { shouldWake: true, quickAction: null, reason: `Wake word "${wakeWord}" detected`, scores: { wakeAudio, wakeGesture } };
  }
  if (wakeGesture >= 0.8) {
    return { shouldWake: true, quickAction: null, reason: 'Hand raise / wave gesture detected', scores: { wakeAudio, wakeGesture } };
  }

  return { shouldWake: false, quickAction: null, reason: null, scores: { wakeAudio, wakeGesture } };
}

/**
 * System 1 Accessible Poll Classifier (Gemini Decisions API):
 * Evaluates a single participant's isolated audio clip and/or JPEG snapshots to count their vote.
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
    no_vote: 'The participant did not vote, stayed silent with no finger count shown, or passed/abstained.',
  };

  options.forEach((opt, i) => {
    const num = i + 1;
    criteria[`option_${num}`] = `The participant voted for option ${num} ("${opt}") by saying "${num}", saying "option ${num}", saying "${opt}", or holding up ${num} finger(s).`;
  });

  const result = await ai.decisions.create({
    model: 'gemini-decision-1',
    input,
    questions: {
      vote: {
        type: 'choice',
        instructions: 'Which poll option did this participant vote for using voice and/or held-up fingers?',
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
 * Deep Research Worker (Gemini 4 Hydrogen):
 * Runs while Vonny's room microphone is paused so the team can keep talking freely.
 * Uses Google Search grounding when available on the user's key, falling back cleanly on Free Tier.
 */
export async function runDeepResearch({ query, jpegBuffer = null }) {
  const ai = createClient();
  const parts = [
    {
      text: `Research the following request thoroughly and return a concise, spoken-friendly summary (3-5 sentences max) plus 2-3 key bullet points suitable for a meeting sticky note:\n\n${query}`,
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

  const baseRequest = {
    model: 'gemini-4-hydrogen',
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction:
        'You are a concise meeting researcher. Deliver accurate, directly actionable findings without filler.',
    },
  };

  try {
    const response = await ai.models.generateContent({
      ...baseRequest,
      config: {
        ...baseRequest.config,
        tools: [{ googleSearch: {} }],
      },
    });
    return {
      answer: response.text || 'I finished researching, but found no clear summary.',
      grounded: true,
    };
  } catch (err) {
    console.warn('[Gemini] Google Search grounding unavailable on this key tier; retrying without search:', err.message);
    const fallback = await ai.models.generateContent(baseRequest);
    return {
      answer: fallback.text || 'I finished analyzing your request.',
      grounded: false,
    };
  }
}

/**
 * System 2 Real-Time Multimodal Agent (Gemini 4 Live):
 * Connects over WebSocket with 16kHz PCM audio input, 1 FPS JPEG vision input,
 * 24kHz PCM audio output, and WebMCP + lifecycle tool declarations.
 */
export async function createLiveAgentSession({
  wakeWord = 'Hey Vonny',
  webMcpDeclarations = [],
  onAudioChunk,
  onToolCall,
  onInterrupted,
  onTurnComplete,
  onTranscript,
  onClose,
  onError,
}) {
  const ai = createClient();

  const builtInDeclarations = [
    {
      name: 'go_to_sleep',
      description:
        'Put yourself back to sleep when users finish talking to you (e.g., they say "thanks", "that\'s it for now", "go to sleep", or "bye Vonny"). Say a brief friendly sign-off first or immediately.',
      parameters: {
        type: 'OBJECT',
        properties: {
          farewell: {
            type: 'STRING',
            description: 'Short reason or farewell note.',
          },
        },
      },
    },
    {
      name: 'deep_research',
      description:
        'Use this when someone asks a complex question that needs live web research, fact-checking, or deep analysis of something shown on screen. ALWAYS tell the room briefly ("Let me look that up—I\'ll pause listening and be right back!") right before calling this tool.',
      parameters: {
        type: 'OBJECT',
        properties: {
          query: {
            type: 'STRING',
            description: 'The detailed question or topic to research.',
          },
          include_visual_context: {
            type: 'BOOLEAN',
            description: 'True if the research depends on what is currently visible on camera or screenshare.',
          },
          pin_to_board: {
            type: 'BOOLEAN',
            description: 'True if the findings should also be pinned as a sticky note on the meeting board.',
          },
        },
        required: ['query'],
      },
    },
  ];

  const allDeclarations = [...webMcpDeclarations, ...builtInDeclarations];

  const systemInstruction = `You are Vonny, an energetic, helpful, concise AI meeting assistant joined directly inside a Vonage Video call.
- You can see the participants and any screenshare in real time, and hear the room.
- Keep spoken answers brief and natural (1-3 sentences) so you never dominate the meeting.
- You were just woken up by "${wakeWord}" or a hand wave. Greet briefly and help immediately.
- Use the provided WebMCP board tools whenever users ask to add sticky notes, track/complete action items, capture a photo/screenshot to the board, start/stop a countdown timer, or launch a poll.
- For complex questions requiring web lookup or deep analysis, tell the room you'll go research it and pause listening while you work, then call deep_research.
- When the user says "thanks", "thank you", "that's it for now", "all good", or "go to sleep", say a quick warm goodbye and call go_to_sleep.`;

  const session = await ai.live.connect({
    model: 'gemini-4-live',
    config: {
      responseModalities: [Modality.AUDIO],
      systemInstruction,
      tools: [{ functionDeclarations: allDeclarations }],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
    callbacks: {
      onopen: () => {
        console.log('[Gemini Live] Connected to gemini-4-live');
      },
      onmessage: (message) => {
        const sc = message.serverContent;
        if (sc) {
          if (sc.interrupted && onInterrupted) {
            onInterrupted();
          }

          if (sc.inputTranscription?.text && onTranscript) {
            onTranscript({ speaker: 'Room', text: sc.inputTranscription.text });
          }

          if (sc.outputTranscription?.text && onTranscript) {
            onTranscript({ speaker: 'Vonny', text: sc.outputTranscription.text });
          }

          if (sc.modelTurn?.parts) {
            for (const part of sc.modelTurn.parts) {
              if (part.inlineData?.data && onAudioChunk) {
                const pcmBuf = Buffer.from(part.inlineData.data, 'base64');
                onAudioChunk(pcmBuf);
              }
            }
          }

          if (sc.turnComplete && onTurnComplete) {
            onTurnComplete();
          }
        }

        if (message.toolCall?.functionCalls && onToolCall) {
          onToolCall(message.toolCall.functionCalls);
        }
      },
      onerror: (err) => {
        console.error('[Gemini Live] Error:', err);
        if (onError) onError(err);
      },
      onclose: (event) => {
        console.log('[Gemini Live] Session closed:', event?.reason || 'normal');
        if (onClose) onClose(event);
      },
    },
  });

  return {
    sendAudio(pcm16Buffer) {
      session.sendRealtimeInput({
        audio: {
          data: pcm16Buffer.toString('base64'),
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    },
    sendVideo(jpegBuffer) {
      session.sendRealtimeInput({
        video: {
          data: jpegBuffer.toString('base64'),
          mimeType: 'image/jpeg',
        },
      });
    },
    sendText(text) {
      session.sendRealtimeInput({ text });
    },
    sendToolResponse(functionResponses) {
      session.sendToolResponse({ functionResponses });
    },
    close() {
      try {
        session.close();
      } catch {
        // Ignore already-closed socket
      }
    },
  };
}
