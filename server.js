import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import { Vonage } from '@vonage/server-sdk';
import {
  setSignalSender,
  startConnector,
  stopConnector,
  stopAllConnectors,
  updateConnectorConfig,
  getConnectorStatus,
  resolveWebMcpToolResult,
  submitManualPollVote,
  registerScreenShareStream,
  runAccessiblePoll,
} from './connector.js';
import {
  getOrCreateBoard,
  getBoardSnapshot,
  addBoardItem,
  toggleOrCompleteItem,
  saveBoardPhoto,
  getPhotoBlob,
  startBoardTimer,
  stopBoardTimer,
  createBoardPoll,
  setSessionWebMcpTools,
} from './lib/board-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' })); // Supports base64 JPEG from getImgData()
app.use(express.static(path.join(__dirname, 'public')));

if (
  !process.env.VONAGE_APPLICATION_ID ||
  !process.env.VONAGE_PRIVATE_KEY ||
  !process.env.GEMINI_API_KEY
) {
  console.error(
    'Missing VONAGE_APPLICATION_ID, VONAGE_PRIVATE_KEY, or GEMINI_API_KEY. Run "node setup.js" first.'
  );
  process.exit(1);
}

const vonage = new Vonage({
  applicationId: process.env.VONAGE_APPLICATION_ID,
  privateKey: process.env.VONAGE_PRIVATE_KEY,
});

// Wire server-side Vonage Signaling into connector.js
async function broadcastSignal(sessionId, type, payload) {
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  await vonage.video.sendSignal({ type, data }, sessionId);
}
setSignalSender(broadcastSignal);

function getPublicBaseUrl(req) {
  if (process.env.CODESPACE_URL) return process.env.CODESPACE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  return `${proto}://${req.get('host')}`;
}

// 1. Create a brand-new unique routed Vonage session for a meeting
app.post('/api/sessions', async (req, res) => {
  try {
    const session = await vonage.video.createSession({ mediaMode: 'routed' });
    const sessionId = session.sessionId;
    getOrCreateBoard(sessionId);

    const baseUrl = getPublicBaseUrl(req);
    res.json({
      applicationId: process.env.VONAGE_APPLICATION_ID,
      sessionId,
      joinUrl: `${baseUrl}/?sessionId=${encodeURIComponent(sessionId)}`,
      boardUrl: `${baseUrl}/board.html?sessionId=${encodeURIComponent(sessionId)}`,
    });
  } catch (err) {
    console.error('Error creating Vonage session:', err);
    res.status(500).json({ error: 'Failed to create Vonage Video session' });
  }
});

// 2. Mint a publisher (call) or subscriber (companion board) token for an existing sessionId
app.get('/api/sessions/:sessionId/token', (req, res) => {
  const { sessionId } = req.params;
  const role = req.query.role === 'subscriber' ? 'subscriber' : 'publisher';
  const name = String(req.query.name || (role === 'subscriber' ? 'Board Viewer' : 'Participant')).slice(0, 40);

  try {
    getOrCreateBoard(sessionId);
    const token = vonage.video.generateClientToken(sessionId, {
      role,
      data: JSON.stringify({ name, role }),
    });

    res.json({
      applicationId: process.env.VONAGE_APPLICATION_ID,
      sessionId,
      token,
      role,
      connectorStatus: getConnectorStatus(sessionId),
    });
  } catch (err) {
    console.error('Error generating token:', err);
    res.status(500).json({ error: 'Failed to generate client token' });
  }
});

// 3. Generate QR code SVG pointing directly to the session's companion board
app.get('/api/sessions/:sessionId/qr', async (req, res) => {
  const { sessionId } = req.params;
  const boardUrl = `${getPublicBaseUrl(req)}/board.html?sessionId=${encodeURIComponent(sessionId)}`;

  try {
    const svg = await QRCode.toString(boardUrl, {
      type: 'svg',
      margin: 1,
      width: 180,
      color: { dark: '#000000', light: '#ffffff' },
    });
    res.type('image/svg+xml').send(svg);
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// 4. Hydrate current board state for late joiners & /board.html
app.get('/api/board/:sessionId', (req, res) => {
  res.json(getBoardSnapshot(req.params.sessionId));
});

// 5. Persist board mutations from either the call UI or /board.html and broadcast via Signal
app.post('/api/board/:sessionId/action', async (req, res) => {
  const { sessionId } = req.params;
  const { tool, args = {} } = req.body;

  try {
    let result = null;
    if (tool === 'add_sticky_note') {
      result = addBoardItem(sessionId, {
        type: args.type === 'task' ? 'task' : 'note',
        text: args.text,
        assignee: args.assignee,
        source: args.source || 'participant',
      });
    } else if (tool === 'complete_action_item') {
      result = toggleOrCompleteItem(sessionId, {
        id: args.id,
        query: args.query,
        completed: args.completed !== undefined ? args.completed : true,
      });
    } else if (tool === 'start_countdown_timer') {
      result = startBoardTimer(sessionId, {
        durationSeconds: args.duration_seconds ?? args.durationSeconds ?? 60,
        label: args.label || 'Meeting Timer',
      });
    } else if (tool === 'stop_timer') {
      stopBoardTimer(sessionId);
      result = { stopped: true };
    } else if (tool === 'launch_poll') {
      const poll = createBoardPoll(sessionId, {
        question: args.question,
        options: args.options,
      });
      result = poll;
      // If Vonny is active in this session, trigger turn-by-turn Decisions API voting
      if (getConnectorStatus(sessionId).active) {
        setTimeout(() => runAccessiblePoll(undefined, poll), 1200);
      }
    } else {
      return res.status(400).json({ error: `Unsupported board action: ${tool}` });
    }

    const snapshot = getBoardSnapshot(sessionId);
    await broadcastSignal(sessionId, 'board_update', snapshot);
    res.json({ ok: true, result, board: snapshot });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 6. Upload base64 JPEG captured via publisher.getImgData() / subscriber.getImgData()
app.post('/api/uploads/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  const { imageData, caption, capturedBy } = req.body;

  try {
    const photo = saveBoardPhoto(sessionId, {
      base64Data: imageData,
      caption,
      capturedBy,
    });
    const snapshot = getBoardSnapshot(sessionId);
    await broadcastSignal(sessionId, 'board_update', snapshot);
    res.json({ ok: true, photo, board: snapshot });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Serve stored board snapshots
app.get('/api/uploads/:sessionId/:photoId', (req, res) => {
  const blob = getPhotoBlob(req.params.sessionId, req.params.photoId);
  if (!blob) return res.status(404).send('Photo not found');
  res.setHeader('Content-Type', blob.mimeType);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(blob.buffer);
});

// 7. Video Connector lifecycle & live settings
app.post('/api/connector/start', async (req, res) => {
  const { sessionId, wakeWord = 'Hey Vonny', robotVoice = false } = req.body;
  if (!sessionId) return res.status(400).json({ error: 'sessionId is required' });

  try {
    const connectorToken = vonage.video.generateClientToken(sessionId, {
      role: 'publisher',
      data: JSON.stringify({ name: 'Vonny AI Assistant', role: 'video-connector' }),
    });

    const status = await startConnector({
      applicationId: process.env.VONAGE_APPLICATION_ID,
      sessionId,
      token: connectorToken,
      wakeWord,
      robotVoice,
    });

    res.json(status);
  } catch (err) {
    console.error('Failed to start Video Connector:', err);
    res.status(500).json({ error: 'Failed to start Video Connector', details: err.message });
  }
});

app.post('/api/connector/config', async (req, res) => {
  const { sessionId, wakeWord, robotVoice, action } = req.body;
  const status = await updateConnectorConfig(sessionId, { wakeWord, robotVoice, action });
  if (!status) return res.status(404).json({ error: 'Video Connector is not active in this session' });
  res.json(status);
});

app.post('/api/connector/screenshare', (req, res) => {
  const { sessionId, streamId } = req.body;
  registerScreenShareStream(sessionId, streamId);
  res.json({ ok: true });
});

app.post('/api/connector/stop', async (req, res) => {
  const { sessionId } = req.body;
  if (sessionId) await stopConnector(sessionId);
  res.json({ active: false, state: 'OFFLINE' });
});

// 8. WebMCP tool registration, execution callbacks, and accessible poll click-to-vote
app.post('/api/webmcp/tools', (req, res) => {
  const { sessionId, tools } = req.body;
  if (!sessionId) return res.status(400).json({ error: 'sessionId is required' });
  setSessionWebMcpTools(sessionId, tools);
  res.json({ ok: true, count: Array.isArray(tools) ? tools.length : 0 });
});

app.post('/api/webmcp/result', (req, res) => {
  const { callId, result } = req.body;
  const resolved = resolveWebMcpToolResult(callId, result);
  res.json({ ok: resolved });
});

app.post('/api/poll/vote', async (req, res) => {
  const { sessionId, connectionId, name, optionIndex } = req.body;
  const ok = submitManualPollVote(sessionId, { connectionId, name, optionIndex });
  if (ok) {
    await broadcastSignal(sessionId, 'board_update', getBoardSnapshot(sessionId));
  }
  res.json({ ok });
});

const server = app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await stopAllConnectors();
    server.close(() => process.exit(0));
  });
}