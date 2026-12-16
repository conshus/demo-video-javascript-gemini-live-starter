/**
 * Builds the meeting assistant WebMCP tool definitions.
 * Both Chrome WebMCP (`document.modelContext`) and Gemini 4 Live share these exact schemas.
 */
export function createMeetingTools({
  sessionId = null,
  getSessionId = () => sessionId,
  getUserName = () => 'Participant',
  onCapturePhoto = null,
  boardOnly = false,
}) {
  async function postBoardAction(tool, args) {
    const activeSessionId = getSessionId();
    if (!activeSessionId) {
      return { ok: false, error: 'Join or start a meeting before running board tools.' };
    }
    const res = await fetch(`/api/board/${encodeURIComponent(activeSessionId)}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool, args: { ...args, source: getUserName() } }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Tool "${tool}" failed`);
    return data;
  }

  const tools = [
    {
      name: 'add_sticky_note',
      description:
        'Add a new sticky note or actionable task to the shared meeting board. Use type "task" for action items with optional assignee, or "note" for general ideas and decisions.',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['note', 'task'],
            description: 'Whether this entry is a general sticky note or an actionable task.',
          },
          text: {
            type: 'string',
            description: 'The concise text of the sticky note or action item.',
          },
          assignee: {
            type: 'string',
            description: 'Optional name of the person assigned to this task.',
          },
        },
        required: ['text'],
      },
      execute: async (args) => postBoardAction('add_sticky_note', args),
    },
    {
      name: 'complete_action_item',
      description:
        'Mark an existing action item or sticky note on the meeting board as completed by its ID or matching keywords.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Exact item ID if known.',
          },
          query: {
            type: 'string',
            description: 'Keywords from the task text to match and check off.',
          },
          completed: {
            type: 'boolean',
            description: 'True to check off, false to reopen. Defaults to true.',
          },
        },
      },
      execute: async (args) => postBoardAction('complete_action_item', args),
    },
  ];

  if (!boardOnly) {
    tools.push(
      {
        name: 'capture_board_photo',
        description:
          'Capture a snapshot from an active screenshare or participant camera and pin it to the shared meeting board.',
        inputSchema: {
          type: 'object',
          properties: {
            caption: {
              type: 'string',
              description: 'Short label describing what is being captured (e.g., "Whiteboard diagram", "Architecture slide").',
            },
            target: {
              type: 'string',
              enum: ['auto', 'screenshare', 'camera'],
              description: 'Prefer screenshare, camera, or auto (screenshare if active, else camera).',
            },
          },
        },
        execute: async (args) => {
          if (!onCapturePhoto) {
            return { ok: false, error: 'Photo capture is only available in the video call.' };
          }
          return onCapturePhoto(args);
        },
      },
      {
        name: 'start_countdown_timer',
        description: 'Start a visible countdown timer synced across the video call and companion boards.',
        inputSchema: {
          type: 'object',
          properties: {
            duration_seconds: {
              type: 'integer',
              description: 'Length of the timer in seconds (e.g., 120 for 2 minutes).',
            },
            label: {
              type: 'string',
              description: 'Short label for the timer (e.g., "Brainstorm Sprint").',
            },
          },
          required: ['duration_seconds'],
        },
        execute: async (args) => postBoardAction('start_countdown_timer', args),
      },
      {
        name: 'stop_timer',
        description: 'Stop and clear the currently running meeting countdown timer.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
        execute: async (args) => postBoardAction('stop_timer', args),
      },
      {
        name: 'launch_poll',
        description:
          'Launch an accessible turn-by-turn meeting poll with 2 to 4 options. Participants vote one at a time by speaking, holding up fingers, or clicking.',
        inputSchema: {
          type: 'object',
          properties: {
            question: {
              type: 'string',
              description: 'The poll question to ask the room.',
            },
            options: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of 2 to 4 short poll options.',
            },
          },
          required: ['question', 'options'],
        },
        execute: async (args) => postBoardAction('launch_poll', args),
      }
    );
  }

  return tools;
}

/**
 * Registers tools with Chrome's WebMCP API when available (`document.modelContext`
 * in Chrome 150+, with fallback to `navigator.modelContext`).
 */
export function registerWebMcpTools(tools) {
  const modelContext =
    typeof document !== 'undefined' && document.modelContext
      ? document.modelContext
      : typeof navigator !== 'undefined' && navigator.modelContext
        ? navigator.modelContext
        : null;

  if (!modelContext || typeof modelContext.registerTool !== 'function') {
    return { supported: false, apiName: null };
  }

  const apiName = document.modelContext ? 'document.modelContext' : 'navigator.modelContext';

  for (const tool of tools) {
    try {
      modelContext.registerTool({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        execute: async (input) => {
          const result = await tool.execute(input || {});
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
          };
        },
      });
    } catch (err) {
      console.warn(`[WebMCP] Could not register "${tool.name}":`, err.message);
    }
  }

  return { supported: true, apiName };
}

/**
 * Converts standard lowercase JSON Schema tool definitions into Gemini Live
 * `functionDeclarations` (uppercase Schema type enums).
 */
function convertSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') return undefined;
  const out = {};

  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.required) out.required = schema.required;

  if (schema.properties) {
    out.properties = {};
    for (const [key, prop] of Object.entries(schema.properties)) {
      out.properties[key] = convertSchemaForGemini(prop);
    }
  }
  if (schema.items) {
    out.items = convertSchemaForGemini(schema.items);
  }

  return out;
}

export function toGeminiFunctionDeclarations(tools) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: convertSchemaForGemini(tool.inputSchema),
  }));
}

/**
 * Generates a clean Markdown meeting recap suitable for dropping into any AI tool.
 */
export function buildRecapMarkdown(board, origin = window.location.origin) {
  const lines = [];
  const exportedAt = new Date().toLocaleString();

  lines.push(`# Meeting Recap`);
  lines.push('');
  lines.push(`- **Session ID:** \`${board.sessionId || 'unknown'}\``);
  lines.push(`- **Exported:** ${exportedAt}`);
  lines.push('');

  const items = board.items || [];
  const openTasks = items.filter((i) => i.type === 'task' && !i.completed);
  const doneTasks = items.filter((i) => i.type === 'task' && i.completed);
  const notes = items.filter((i) => i.type !== 'task');

  lines.push(`## Action Items`);
  if (openTasks.length === 0 && doneTasks.length === 0) {
    lines.push('_No action items recorded._');
  } else {
    for (const t of openTasks) {
      const owner = t.assignee ? ` _(@${t.assignee})_` : '';
      lines.push(`- [ ] ${t.text}${owner}`);
    }
    for (const t of doneTasks) {
      const owner = t.assignee ? ` _(@${t.assignee})_` : '';
      lines.push(`- [x] ${t.text}${owner}`);
    }
  }
  lines.push('');

  lines.push(`## Sticky Notes & Decisions`);
  if (notes.length === 0) {
    lines.push('_No sticky notes recorded._');
  } else {
    for (const n of notes) {
      const check = n.completed ? '~~' : '';
      lines.push(`- ${check}${n.text}${check}`);
    }
  }
  lines.push('');

  const allPolls = [];
  if (board.poll) allPolls.push(board.poll);
  for (const p of board.pollHistory || []) {
    if (!allPolls.some((x) => x.id === p.id)) allPolls.push(p);
  }

  if (allPolls.length > 0) {
    lines.push(`## Polls`);
    for (const poll of allPolls) {
      lines.push(`### ${poll.question}`);
      const votes = Object.values(poll.votes || {});
      poll.options.forEach((opt, idx) => {
        const voters = votes.filter((v) => v.optionIndex === idx).map((v) => v.name);
        const who = voters.length ? ` (${voters.join(', ')})` : '';
        lines.push(`- **${idx + 1}. ${opt}:** ${voters.length} vote${voters.length === 1 ? '' : 's'}${who}`);
      });
      lines.push('');
    }
  }

  const photos = board.photos || [];
  if (photos.length > 0) {
    lines.push(`## Captured Board Snapshots`);
    for (const p of photos) {
      const fullUrl = p.url.startsWith('http') ? p.url : `${origin}${p.url}`;
      lines.push(`- **${p.caption}** (captured by ${p.capturedBy}): ${fullUrl}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function downloadRecapMarkdown(board) {
  const md = buildRecapMarkdown(board);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const shortSession = (board.sessionId || 'meeting').slice(-8);
  a.href = url;
  a.download = `meeting-recap-${shortSession}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}