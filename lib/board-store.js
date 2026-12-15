import crypto from 'crypto';

const boards = new Map();
const photoBlobs = new Map(); // `${sessionId}/${photoId}` -> { buffer, mimeType }

function shortId() {
  return crypto.randomBytes(4).toString('hex');
}

export function getOrCreateBoard(sessionId) {
  if (!boards.has(sessionId)) {
    boards.set(sessionId, {
      sessionId,
      createdAt: new Date().toISOString(),
      items: [],          // { id, type: 'note' | 'task', text, assignee, completed, createdAt, source }
      photos: [],         // { id, url, caption, capturedBy, createdAt }
      timer: null,        // { label, durationSeconds, endsAt, running }
      poll: null,         // { id, question, options: [], votes: { [connId]: { name, optionIndex, method, confidence } }, status: 'active' | 'closed', currentVoter: null }
      pollHistory: [],    // completed polls for Export Recap
      webMcpTools: [],    // JSON Schema tool declarations uploaded from client
    });
  }
  return boards.get(sessionId);
}

export function getBoardSnapshot(sessionId) {
  const b = getOrCreateBoard(sessionId);
  return {
    sessionId: b.sessionId,
    createdAt: b.createdAt,
    items: b.items,
    photos: b.photos,
    timer: b.timer,
    poll: b.poll,
    pollHistory: b.pollHistory,
  };
}

export function addBoardItem(sessionId, { type = 'note', text, assignee = '', source = 'user' }) {
  const board = getOrCreateBoard(sessionId);
  const item = {
    id: shortId(),
    type: type === 'task' ? 'task' : 'note',
    text: String(text || '').trim(),
    assignee: String(assignee || '').trim(),
    completed: false,
    source,
    createdAt: new Date().toISOString(),
  };
  if (!item.text) return null;
  board.items.unshift(item);
  return item;
}

export function toggleOrCompleteItem(sessionId, { id, query, completed = true }) {
  const board = getOrCreateBoard(sessionId);
  let target = null;

  if (id) {
    target = board.items.find((i) => i.id === id);
  } else if (query) {
    const q = String(query).toLowerCase();
    target = board.items.find((i) => !i.completed && i.text.toLowerCase().includes(q))
      || board.items.find((i) => i.text.toLowerCase().includes(q));
  }

  if (!target) return null;
  target.completed = Boolean(completed);
  return target;
}

export function getOpenTasks(sessionId) {
  const board = getOrCreateBoard(sessionId);
  return board.items
    .filter((i) => !i.completed)
    .map((i) => ({ id: i.id, text: i.text }));
}

export function saveBoardPhoto(sessionId, { base64Data, caption = 'Board Snapshot', capturedBy = 'Participant' }) {
  const board = getOrCreateBoard(sessionId);
  const cleanBase64 = String(base64Data || '').replace(/^data:image\/\w+;base64,/, '');
  const buffer = Buffer.from(cleanBase64, 'base64');

  if (buffer.byteLength === 0 || buffer.byteLength > 6 * 1024 * 1024) {
    throw new Error('Invalid or oversized image payload (max 6 MB).');
  }

  const photoId = `${shortId()}.jpg`;
  photoBlobs.set(`${sessionId}/${photoId}`, { buffer, mimeType: 'image/jpeg' });

  const photo = {
    id: photoId,
    url: `/api/uploads/${encodeURIComponent(sessionId)}/${photoId}`,
    caption: String(caption || 'Board Snapshot').trim(),
    capturedBy,
    createdAt: new Date().toISOString(),
  };

  board.photos.unshift(photo);
  return photo;
}

export function getPhotoBlob(sessionId, photoId) {
  return photoBlobs.get(`${sessionId}/${photoId}`) || null;
}

export function startBoardTimer(sessionId, { durationSeconds = 60, label = 'Meeting Timer' }) {
  const board = getOrCreateBoard(sessionId);
  const clamped = Math.max(5, Math.min(3600, Math.round(Number(durationSeconds) || 60)));
  board.timer = {
    label: String(label || 'Meeting Timer').trim(),
    durationSeconds: clamped,
    endsAt: Date.now() + clamped * 1000,
    running: true,
  };
  return board.timer;
}

export function stopBoardTimer(sessionId) {
  const board = getOrCreateBoard(sessionId);
  board.timer = null;
  return null;
}

export function isTimerRunning(sessionId) {
  const board = getOrCreateBoard(sessionId);
  if (!board.timer || !board.timer.running) return false;
  if (Date.now() >= board.timer.endsAt) {
    board.timer.running = false;
    return false;
  }
  return true;
}

export function createBoardPoll(sessionId, { question, options = [] }) {
  const board = getOrCreateBoard(sessionId);
  const cleanOptions = options
    .map((o) => String(o || '').trim())
    .filter(Boolean)
    .slice(0, 4);

  if (!question || cleanOptions.length < 2) {
    throw new Error('A poll requires a question and 2 to 4 options.');
  }

  // Archive previous poll if one existed
  if (board.poll && board.poll.status === 'closed') {
    board.pollHistory.unshift(board.poll);
  }

  board.poll = {
    id: shortId(),
    question: String(question).trim(),
    options: cleanOptions,
    votes: {},          // connectionId -> { name, optionIndex, method, confidence }
    status: 'active',
    currentVoter: null, // { connectionId, name, endsAt }
    createdAt: new Date().toISOString(),
  };

  return board.poll;
}

export function setPollCurrentVoter(sessionId, voter) {
  const board = getOrCreateBoard(sessionId);
  if (!board.poll) return null;
  board.poll.currentVoter = voter;
  return board.poll;
}

export function recordPollVote(sessionId, { connectionId, name, optionIndex, method = 'decisions-api', confidence = 1 }) {
  const board = getOrCreateBoard(sessionId);
  if (!board.poll || board.poll.status !== 'active') return null;
  if (optionIndex < 0 || optionIndex >= board.poll.options.length) return null;

  board.poll.votes[connectionId] = {
    name: name || 'Participant',
    optionIndex,
    method,
    confidence,
  };

  return board.poll;
}

export function closeBoardPoll(sessionId) {
  const board = getOrCreateBoard(sessionId);
  if (!board.poll) return null;

  board.poll.status = 'closed';
  board.poll.currentVoter = null;
  board.pollHistory.unshift({ ...board.poll });
  return board.poll;
}

export function setSessionWebMcpTools(sessionId, tools = []) {
  const board = getOrCreateBoard(sessionId);
  board.webMcpTools = Array.isArray(tools) ? tools : [];
  return board.webMcpTools;
}

export function getSessionWebMcpTools(sessionId) {
  return getOrCreateBoard(sessionId).webMcpTools;
}