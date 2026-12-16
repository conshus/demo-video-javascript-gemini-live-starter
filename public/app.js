import {
  createMeetingTools,
  registerWebMcpTools,
  toGeminiFunctionDeclarations,
  downloadRecapMarkdown,
} from './webmcp-tools.js';

const ui = {
  webmcpBanner: document.getElementById('webmcpBanner'),
  dismissBannerBtn: document.getElementById('dismissBannerBtn'),
  webmcpBadge: document.getElementById('webmcpBadge'),
  agentBadge: document.getElementById('agentBadge'),
  copyInviteBtn: document.getElementById('copyInviteBtn'),
  displayNameInput: document.getElementById('displayNameInput'),
  joinBtn: document.getElementById('joinBtn'),
  cameraToggleBtn: document.getElementById('cameraToggleBtn'),
  micToggleBtn: document.getElementById('micToggleBtn'),
  screenShareBtn: document.getElementById('screenShareBtn'),
  connectorBtn: document.getElementById('connectorBtn'),
  wakeSleepBtn: document.getElementById('wakeSleepBtn'),
  wakeWordInput: document.getElementById('wakeWordInput'),
  robotVoiceToggle: document.getElementById('robotVoiceToggle'),
  statusMsg: document.getElementById('statusMsg'),
  pollTurnBanner: document.getElementById('pollTurnBanner'),
  pollTurnTitle: document.getElementById('pollTurnTitle'),
  pollTurnHint: document.getElementById('pollTurnHint'),
  pollTurnCountdown: document.getElementById('pollTurnCountdown'),
  pollVoteButtons: document.getElementById('pollVoteButtons'),
  vonnyStage: document.getElementById('vonnyStage'),
  vonnyPlaceholder: document.getElementById('vonnyPlaceholder'),
  vonnySubLabel: document.getElementById('vonnySubLabel'),
  sessionIdPill: document.getElementById('sessionIdPill'),
  videoGrid: document.getElementById('videoGrid'),
  transcriptLog: document.getElementById('transcriptLog'),
  exportRecapBtn: document.getElementById('exportRecapBtn'),
  timerBox: document.getElementById('timerBox'),
  timerLabel: document.getElementById('timerLabel'),
  timerDisplay: document.getElementById('timerDisplay'),
  stopTimerBtn: document.getElementById('stopTimerBtn'),
  pollCard: document.getElementById('pollCard'),
  pollQuestion: document.getElementById('pollQuestion'),
  pollStatusBadge: document.getElementById('pollStatusBadge'),
  pollResults: document.getElementById('pollResults'),
  addNoteForm: document.getElementById('addNoteForm'),
  noteTypeSelect: document.getElementById('noteTypeSelect'),
  noteTextInput: document.getElementById('noteTextInput'),
  addNoteBtn: document.getElementById('addNoteBtn'),
  snapPhotoBtn: document.getElementById('snapPhotoBtn'),
  quickPollBtn: document.getElementById('quickPollBtn'),
  boardItemsList: document.getElementById('boardItemsList'),
  boardPhotosGrid: document.getElementById('boardPhotosGrid'),
  qrSection: document.getElementById('qrSection'),
  qrContainer: document.getElementById('qrContainer'),
  boardDirectLink: document.getElementById('boardDirectLink'),
};

const urlParams = new URLSearchParams(window.location.search);
let currentSessionId = urlParams.get('sessionId') || null;

let session = null;
let publisher = null;
let screenPublisher = null;
let isJoined = false;
let isCamOn = true;
let isMicOn = true;
let isConnectorActive = false;
let currentAgentState = 'OFFLINE';
let latestBoard = null;
let activePollTurn = null;

// Track connected human subscribers & connections for deterministic photo capture & clean teardown
const subscribersByStreamId = new Map(); // streamId -> { subscriber, isScreenShare, connectionId }
const humanConnections = new Map();      // connectionId -> creationTime

ui.dismissBannerBtn.addEventListener('click', () => {
  ui.webmcpBanner.hidden = true;
});

function setStatus(msg, isError = false) {
  ui.statusMsg.textContent = msg;
  ui.statusMsg.classList.toggle('error', isError);
}

function appendTranscript(speaker, text) {
  const row = document.createElement('div');
  row.className = 'transcript-entry';
  const strong = document.createElement('strong');
  strong.textContent = `${speaker}: `;
  row.appendChild(strong);
  row.appendChild(document.createTextNode(text));
  ui.transcriptLog.appendChild(row);
  ui.transcriptLog.scrollTop = ui.transcriptLog.scrollHeight;
}

function parseMeta(raw) {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return { name: raw || 'Participant', role: 'publisher' };
  }
}

function updateAgentBadge(state, label = '') {
  currentAgentState = state;
  ui.agentBadge.textContent = state;
  ui.agentBadge.className = `badge badge-${state.toLowerCase()}`;
  ui.vonnySubLabel.textContent = label || state;

  if (isConnectorActive) {
    ui.wakeSleepBtn.disabled = false;
    ui.wakeSleepBtn.textContent = state === 'SLEEPING' ? 'Wake Now' : 'Sleep Now';
  }
}

/**
 * Compresses raw base64 PNG from Vonage `getImgData()` into a lightweight JPEG base64 string.
 */
function pngBase64ToJpegBase64(rawPngBase64) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const maxW = 960;
      const scale = img.width > maxW ? maxW / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => reject(new Error('Failed to decode captured frame'));
    img.src = rawPngBase64.startsWith('data:')
      ? rawPngBase64
      : `data:image/png;base64,${rawPngBase64}`;
  });
}

/**
 * Captures a frame from the active screenshare (if any) or local camera via Vonage `getImgData()`,
 * uploads it to `/api/uploads/:sessionId`, and pins the hosted URL to the shared board.
 */
async function capturePhotoAndUpload({ caption = 'Board Snapshot', target = 'auto' } = {}) {
  if (!currentSessionId) throw new Error('Not in a session');

  let rawBase64 = null;
  let capturedSource = ui.displayNameInput.value.trim() || 'Participant';

  // 1. Prefer active screenshare when target is 'auto' or 'screenshare'
  if (target !== 'camera') {
    if (screenPublisher) {
      rawBase64 = screenPublisher.getImgData();
      capturedSource = `${capturedSource} (Screen)`;
    } else {
      for (const entry of subscribersByStreamId.values()) {
        if (entry.isScreenShare) {
          rawBase64 = entry.subscriber.getImgData();
          capturedSource = 'Shared Screen';
          break;
        }
      }
    }
  }

  // 2. Fall back to local camera publisher
  if (!rawBase64 && publisher && isCamOn) {
    rawBase64 = publisher.getImgData();
  }

  // 3. Fall back to any remote human camera
  if (!rawBase64) {
    for (const entry of subscribersByStreamId.values()) {
      rawBase64 = entry.subscriber.getImgData();
      if (rawBase64) break;
    }
  }

  if (!rawBase64) {
    return { ok: false, error: 'No active camera or screenshare available to capture.' };
  }

  const jpegDataUrl = await pngBase64ToJpegBase64(rawBase64);
  const res = await fetch(`/api/uploads/${encodeURIComponent(currentSessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageData: jpegDataUrl,
      caption,
      capturedBy: capturedSource,
    }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Upload failed');
  return { ok: true, photoUrl: data.photo.url, caption: data.photo.caption };
}

/**
 * Deterministic leader check so only ONE browser uploads a photo when Vonny broadcasts
 * `capture_board_photo` to a multi-participant room.
 */
function shouldThisClientHandleCapture() {
  if (screenPublisher) return true;
  if (!session?.connection) return false;

  // If someone else is sharing their screen, let their browser handle it
  for (const entry of subscribersByStreamId.values()) {
    if (entry.isScreenShare) return false;
  }

  const myConnId = session.connection.connectionId;
  const myTime = session.connection.creationTime ?? Number.MAX_SAFE_INTEGER;

  for (const [connId, created] of humanConnections.entries()) {
    if (connId === myConnId) continue;
    if (created < myTime || (created === myTime && connId < myConnId)) {
      return false;
    }
  }
  return true;
}

// 1. Start / Join or Leave Meeting
ui.joinBtn.addEventListener('click', async () => {
  if (isJoined) {
    await leaveMeeting();
    return;
  }

  const name = ui.displayNameInput.value.trim() || 'Participant';
  ui.joinBtn.disabled = true;
  setStatus('Preparing Vonage Video session...');

  try {
    if (!currentSessionId) {
      const createRes = await fetch('/api/sessions', { method: 'POST' });
      if (!createRes.ok) throw new Error('Could not create Vonage session');
      const created = await createRes.json();
      currentSessionId = created.sessionId;
      const newUrl = `${window.location.pathname}?sessionId=${encodeURIComponent(currentSessionId)}`;
      window.history.replaceState({}, '', newUrl);
    }

    const tokenRes = await fetch(
      `/api/sessions/${encodeURIComponent(currentSessionId)}/token?role=publisher&name=${encodeURIComponent(name)}`
    );
    if (!tokenRes.ok) throw new Error('Failed to fetch client token');
    const { applicationId, sessionId, token, connectorStatus } = await tokenRes.json();

    await connectAndPublish({ applicationId, sessionId, token, name });

    await fetch('/api/webmcp/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        tools: toGeminiFunctionDeclarations(meetingTools),
      }),
    });

    // Hydrate board + load companion QR code
    const boardRes = await fetch(`/api/board/${encodeURIComponent(sessionId)}`);
    if (boardRes.ok) {
      renderBoard(await boardRes.json());
    }
    await loadCompanionQr(sessionId);

    // Sync connector state if Vonny was already active in this room
    if (connectorStatus?.active) {
      isConnectorActive = true;
      ui.connectorBtn.textContent = 'Remove Vonny';
      ui.connectorBtn.classList.add('btn-danger');
      if (connectorStatus.wakeWord) ui.wakeWordInput.value = connectorStatus.wakeWord;
      ui.robotVoiceToggle.checked = Boolean(connectorStatus.robotVoice);
      updateAgentBadge(connectorStatus.state);
    }

    isJoined = true;
    ui.joinBtn.textContent = 'Leave Meeting';
    ui.joinBtn.classList.add('btn-danger');
    ui.joinBtn.disabled = false;
    ui.displayNameInput.disabled = true;
    ui.copyInviteBtn.hidden = false;
    ui.cameraToggleBtn.disabled = false;
    ui.micToggleBtn.disabled = false;
    ui.screenShareBtn.disabled = false;
    ui.connectorBtn.disabled = false;
    ui.addNoteBtn.disabled = false;
    ui.snapPhotoBtn.disabled = false;
    ui.quickPollBtn.disabled = false;
    ui.exportRecapBtn.disabled = false;
    ui.sessionIdPill.textContent = `Session: …${sessionId.slice(-10)}`;

    setStatus('Connected! Click "Add Vonny (AI Agent)" to invite the multimodal assistant.');
  } catch (err) {
    console.error(err);
    setStatus(`Error: ${err.message}`, true);
    ui.joinBtn.disabled = false;
  }
});

async function connectAndPublish({ applicationId, sessionId, token, name }) {
  session = OT.initSession(applicationId, sessionId);

  session.on('connectionCreated', (event) => {
    const meta = parseMeta(event.connection.data);
    if (meta.role === 'publisher') {
      humanConnections.set(event.connection.connectionId, event.connection.creationTime);
    }
  });

  session.on('connectionDestroyed', (event) => {
    humanConnections.delete(event.connection.connectionId);
  });

  session.on('streamCreated', (event) => {
    const meta = parseMeta(event.stream.connection?.data);
    const isVonny = meta.role === 'video-connector';
    const isScreenShare = event.stream.videoType === 'screen';

    if (isVonny) {
      ui.vonnyPlaceholder.hidden = true;
      session.subscribe(
        event.stream,
        'vonnyStage',
        { insertMode: 'append', width: '100%', height: '100%', showControls: false },
        (err) => {
          if (err) setStatus(`Could not subscribe to Vonny: ${err.message}`, true);
        }
      );
      return;
    }

    const tile = document.createElement('div');
    tile.className = `video-tile ${isScreenShare ? 'screenshare-tile' : ''}`;
    tile.id = `tile-${event.stream.streamId}`;
    tile.dataset.connectionId = event.stream.connection.connectionId;

    const label = document.createElement('span');
    label.className = 'tile-label';
    label.textContent = isScreenShare ? `${meta.name} (Screen)` : meta.name;
    tile.appendChild(label);
    ui.videoGrid.appendChild(tile);

    const subscriber = session.subscribe(
      event.stream,
      tile,
      { insertMode: 'append', width: '100%', height: '100%' },
      (err) => {
        if (err) console.error('Subscribe error:', err);
      }
    );

    subscribersByStreamId.set(event.stream.streamId, {
      subscriber,
      isScreenShare,
      connectionId: event.stream.connection.connectionId,
    });
  });

  session.on('streamDestroyed', (event) => {
    const meta = parseMeta(event.stream.connection?.data);
    if (meta.role === 'video-connector') {
      ui.vonnyPlaceholder.hidden = false;
      return;
    }
    subscribersByStreamId.delete(event.stream.streamId);
    document.getElementById(`tile-${event.stream.streamId}`)?.remove();
  });

  // Real-time Vonage Signals from the server / Vonny
  session.on('signal:agent_state', (event) => {
    const data = JSON.parse(event.data);
    updateAgentBadge(data.state, data.label);
  });

  session.on('signal:board_update', (event) => {
    renderBoard(JSON.parse(event.data));
  });

  session.on('signal:transcript', (event) => {
    const { speaker, text } = JSON.parse(event.data);
    appendTranscript(speaker, text);
  });

  session.on('signal:webmcp_call', async (event) => {
    const { callId, tool, args, source } = JSON.parse(event.data);
    appendTranscript('WebMCP', `${source} invoked ${tool}(${JSON.stringify(args || {})})`);

    if (tool === 'capture_board_photo' && shouldThisClientHandleCapture()) {
      try {
        const result = await capturePhotoAndUpload(args || {});
        await fetch('/api/webmcp/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callId, result }),
        });
      } catch (err) {
        await fetch('/api/webmcp/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ callId, result: { ok: false, error: err.message } }),
        });
      }
    }
  });

  session.on('signal:poll_turn', (event) => {
    const data = JSON.parse(event.data);
    handlePollTurnSignal(data);
  });

  await new Promise((resolve, reject) => {
    session.connect(token, (err) => (err ? reject(err) : resolve()));
  });

  // Create local camera tile
  const localTile = document.createElement('div');
  localTile.className = 'video-tile local-tile';
  localTile.id = 'tile-local';
  localTile.dataset.connectionId = session.connection.connectionId;
  const localLabel = document.createElement('span');
  localLabel.className = 'tile-label';
  localLabel.textContent = `${name} (You)`;
  localTile.appendChild(localLabel);
  ui.videoGrid.prepend(localTile);

  publisher = OT.initPublisher(localTile, {
    insertMode: 'append',
    width: '100%',
    height: '100%',
    resolution: '640x480',
    frameRate: 15,
    name,
  });

  await new Promise((resolve, reject) => {
    session.publish(publisher, (err) => (err ? reject(err) : resolve()));
  });
}

async function leaveMeeting() {
  if (screenPublisher && session) {
    session.unpublish(screenPublisher);
    screenPublisher.destroy();
    screenPublisher = null;
  }

  // Only stop Vonny automatically if we're the last human participant leaving
  if (isConnectorActive && humanConnections.size <= 1) {
    await fetch('/api/connector/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: currentSessionId }),
    });
    isConnectorActive = false;
  }

  if (publisher && session) {
    session.unpublish(publisher);
    publisher.destroy();
    publisher = null;
  }
  if (session) {
    session.disconnect();
    session = null;
  }

  subscribersByStreamId.clear();
  humanConnections.clear();
  ui.videoGrid.innerHTML = '';
  ui.vonnyPlaceholder.hidden = false;
  ui.pollTurnBanner.hidden = true;
  isJoined = false;

  ui.joinBtn.textContent = 'Start / Join Meeting';
  ui.joinBtn.classList.remove('btn-danger');
  ui.displayNameInput.disabled = false;
  ui.cameraToggleBtn.disabled = true;
  ui.micToggleBtn.disabled = true;
  ui.screenShareBtn.disabled = true;
  ui.connectorBtn.disabled = true;
  ui.wakeSleepBtn.disabled = true;
  ui.addNoteBtn.disabled = true;
  ui.snapPhotoBtn.disabled = true;
  ui.quickPollBtn.disabled = true;
  updateAgentBadge('OFFLINE', 'Disconnected');
  setStatus('Left meeting. You can still export the Markdown recap from the board.');
}

// 2. Camera, Mic, and Screenshare Controls
ui.cameraToggleBtn.addEventListener('click', () => {
  if (!publisher) return;
  isCamOn = !isCamOn;
  publisher.publishVideo(isCamOn);
  ui.cameraToggleBtn.textContent = isCamOn ? 'Cam On' : 'Cam Off';
  ui.cameraToggleBtn.classList.toggle('btn-danger', !isCamOn);
});

ui.micToggleBtn.addEventListener('click', () => {
  if (!publisher) return;
  isMicOn = !isMicOn;
  publisher.publishAudio(isMicOn);
  ui.micToggleBtn.textContent = isMicOn ? 'Mic On' : 'Mic Muted';
  ui.micToggleBtn.classList.toggle('btn-danger', !isMicOn);
});

ui.screenShareBtn.addEventListener('click', () => {
  if (!session) return;

  if (screenPublisher) {
    session.unpublish(screenPublisher);
    screenPublisher.destroy();
    screenPublisher = null;
    document.getElementById('tile-local-screen')?.remove();
    ui.screenShareBtn.textContent = 'Share Screen';
    ui.screenShareBtn.classList.remove('btn-danger');
    return;
  }

  const tile = document.createElement('div');
  tile.className = 'video-tile screenshare-tile';
  tile.id = 'tile-local-screen';
  const lbl = document.createElement('span');
  lbl.className = 'tile-label';
  lbl.textContent = 'Your Screen';
  tile.appendChild(lbl);
  ui.videoGrid.prepend(tile);

  screenPublisher = OT.initPublisher(
    tile,
    {
      videoSource: 'screen',
      audioSource: null,
      insertMode: 'append',
      width: '100%',
      height: '100%',
      maxResolution: { width: 1280, height: 720 },
    },
    (err) => {
      if (err) {
        tile.remove();
        screenPublisher = null;
        setStatus(`Screenshare cancelled: ${err.message}`, true);
        return;
      }

      session.publish(screenPublisher, async (pubErr) => {
        if (pubErr) {
          tile.remove();
          screenPublisher = null;
          setStatus(`Could not publish screenshare: ${pubErr.message}`, true);
          return;
        }

        ui.screenShareBtn.textContent = 'Stop Sharing';
        ui.screenShareBtn.classList.add('btn-danger');

        // Tell the server's compositor this streamId is a screenshare so it gets spotlight priority
        if (screenPublisher.stream?.streamId) {
          await fetch('/api/connector/screenshare', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: currentSessionId,
              streamId: screenPublisher.stream.streamId,
            }),
          });
        }
      });
    }
  );

  screenPublisher.on('mediaStopped', () => {
    if (screenPublisher) {
      ui.screenShareBtn.click();
    }
  });
});

// 3. Vonny Video Connector Lifecycle & Settings
ui.connectorBtn.addEventListener('click', async () => {
  if (!currentSessionId) return;
  ui.connectorBtn.disabled = true;

  try {
    if (isConnectorActive) {
      await fetch('/api/connector/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: currentSessionId }),
      });
      isConnectorActive = false;
      ui.connectorBtn.textContent = 'Add Vonny (AI Agent)';
      ui.connectorBtn.classList.remove('btn-danger');
      ui.wakeSleepBtn.disabled = true;
      updateAgentBadge('OFFLINE', 'Stopped');
      setStatus('Vonny left the meeting.');
    } else {
      setStatus('Connecting Vonny via Vonage Video Connector...');
      const res = await fetch('/api/connector/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: currentSessionId,
          wakeWord: ui.wakeWordInput.value.trim() || 'Hey Vonny',
          robotVoice: ui.robotVoiceToggle.checked,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.details || data.error);

      isConnectorActive = true;
      ui.connectorBtn.textContent = 'Remove Vonny';
      ui.connectorBtn.classList.add('btn-danger');
      updateAgentBadge(data.state, `"${data.wakeWord}" or wave`);
      setStatus(`Vonny joined in low-cost SLEEPING mode. Say "${data.wakeWord}" or wave to wake!`);
    }
  } catch (err) {
    setStatus(`Connector error: ${err.message}`, true);
  } finally {
    ui.connectorBtn.disabled = false;
  }
});

async function pushConnectorConfig(extra = {}) {
  if (!isConnectorActive || !currentSessionId) return;
  await fetch('/api/connector/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: currentSessionId,
      wakeWord: ui.wakeWordInput.value.trim() || 'Hey Vonny',
      robotVoice: ui.robotVoiceToggle.checked,
      ...extra,
    }),
  });
}

ui.wakeWordInput.addEventListener('change', () => pushConnectorConfig());
ui.robotVoiceToggle.addEventListener('change', () => pushConnectorConfig());
ui.wakeSleepBtn.addEventListener('click', () => {
  const action = currentAgentState === 'SLEEPING' ? 'wake' : 'sleep';
  pushConnectorConfig({ action });
});

ui.copyInviteBtn.addEventListener('click', async () => {
  const inviteUrl = `${window.location.origin}/?sessionId=${encodeURIComponent(currentSessionId)}`;
  await navigator.clipboard.writeText(inviteUrl);
  ui.copyInviteBtn.textContent = 'Copied!';
  setTimeout(() => {
    ui.copyInviteBtn.textContent = 'Copy Meeting Link';
  }, 1800);
});

// 4. Shared Board Controls & Rendering
async function loadCompanionQr(sessionId) {
  const boardUrl = `${window.location.origin}/board.html?sessionId=${encodeURIComponent(sessionId)}`;
  ui.boardDirectLink.href = boardUrl;

  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/qr`);
  if (res.ok) {
    ui.qrContainer.innerHTML = await res.text();
    ui.qrSection.hidden = false;
  }
}

ui.addNoteForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = ui.noteTextInput.value.trim();
  if (!text || !currentSessionId) return;

  await fetch(`/api/board/${encodeURIComponent(currentSessionId)}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tool: 'add_sticky_note',
      args: {
        type: ui.noteTypeSelect.value,
        text,
        source: ui.displayNameInput.value.trim() || 'Participant',
      },
    }),
  });
  ui.noteTextInput.value = '';
});

ui.stopTimerBtn.addEventListener('click', async () => {
  if (!currentSessionId) return;
  await fetch(`/api/board/${encodeURIComponent(currentSessionId)}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'stop_timer', args: {} }),
  });
});

ui.snapPhotoBtn.addEventListener('click', async () => {
  ui.snapPhotoBtn.disabled = true;
  try {
    await capturePhotoAndUpload({ caption: 'Manual Snapshot', target: 'auto' });
    setStatus('Snapshot pinned to the shared board.');
  } catch (err) {
    setStatus(`Snapshot failed: ${err.message}`, true);
  } finally {
    ui.snapPhotoBtn.disabled = false;
  }
});

ui.quickPollBtn.addEventListener('click', async () => {
  if (!currentSessionId) return;
  await fetch(`/api/board/${encodeURIComponent(currentSessionId)}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tool: 'launch_poll',
      args: {
        question: 'Which demo feature should we try next?',
        options: ['Sticky Notes', 'Board Photo', 'Deep Research'],
      },
    }),
  });
});

ui.exportRecapBtn.addEventListener('click', () => {
  if (latestBoard) downloadRecapMarkdown(latestBoard);
});

function renderBoard(board) {
  latestBoard = board;
  try {
    localStorage.setItem(`vonny_board_${board.sessionId}`, JSON.stringify(board));
  } catch {
    // Ignore storage quota errors
  }

  // Notes & Action Items
  ui.boardItemsList.innerHTML = '';
  if (!board.items || board.items.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-state';
    li.textContent = 'No notes yet. Ask Vonny to add one or type above.';
    ui.boardItemsList.appendChild(li);
  } else {
    for (const item of board.items) {
      const li = document.createElement('li');
      li.className = `board-item ${item.type} ${item.completed ? 'completed' : ''}`;

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(item.completed);
      checkbox.ariaLabel = `Mark "${item.text}" completed`;
      checkbox.addEventListener('change', async () => {
        await fetch(`/api/board/${encodeURIComponent(board.sessionId)}/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tool: 'complete_action_item',
            args: { id: item.id, completed: checkbox.checked },
          }),
        });
      });

      const content = document.createElement('div');
      content.className = 'item-content';
      const textSpan = document.createElement('span');
      textSpan.textContent = item.text;
      content.appendChild(textSpan);

      const meta = document.createElement('small');
      meta.className = 'muted';
      const parts = [item.type === 'task' ? 'Task' : 'Note'];
      if (item.assignee) parts.push(`@${item.assignee}`);
      meta.textContent = parts.join(' · ');
      content.appendChild(meta);

      li.appendChild(checkbox);
      li.appendChild(content);
      ui.boardItemsList.appendChild(li);
    }
  }

  // Captured Photos
  ui.boardPhotosGrid.innerHTML = '';
  if (!board.photos || board.photos.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'Hold something up or share a screen and say "Save this to the board."';
    ui.boardPhotosGrid.appendChild(p);
  } else {
    for (const photo of board.photos) {
      const fig = document.createElement('figure');
      fig.className = 'photo-card';
      const link = document.createElement('a');
      link.href = photo.url;
      link.target = '_blank';
      link.rel = 'noopener';
      const img = document.createElement('img');
      img.src = photo.url;
      img.alt = photo.caption;
      link.appendChild(img);

      const cap = document.createElement('figcaption');
      cap.textContent = photo.caption;
      fig.appendChild(link);
      fig.appendChild(cap);
      ui.boardPhotosGrid.appendChild(fig);
    }
  }

  // Timer
  if (board.timer) {
    ui.timerBox.hidden = false;
    ui.timerLabel.textContent = board.timer.label || 'Meeting Timer';
    renderTimerTick();
  } else {
    ui.timerBox.hidden = true;
  }

  // Poll Results
  if (board.poll) {
    ui.pollCard.hidden = false;
    ui.pollQuestion.textContent = board.poll.question;
    ui.pollStatusBadge.textContent = board.poll.status.toUpperCase();
    ui.pollResults.innerHTML = '';

    const votes = Object.values(board.poll.votes || {});
    const total = Math.max(1, votes.length);

    board.poll.options.forEach((opt, idx) => {
      const voters = votes.filter((v) => v.optionIndex === idx);
      const pct = Math.round((voters.length / total) * 100);

      const row = document.createElement('div');
      row.className = 'poll-row';

      const top = document.createElement('div');
      top.className = 'poll-row-top';
      top.textContent = `${idx + 1}. ${opt} — ${voters.length} vote${voters.length === 1 ? '' : 's'}`;

      const barWrap = document.createElement('div');
      barWrap.className = 'poll-bar-wrap';
      const bar = document.createElement('div');
      bar.className = 'poll-bar';
      bar.style.width = `${voters.length ? pct : 0}%`;
      barWrap.appendChild(bar);

      row.appendChild(top);
      row.appendChild(barWrap);
      ui.pollResults.appendChild(row);
    });
  } else {
    ui.pollCard.hidden = true;
  }
}

function handlePollTurnSignal(data) {
  // Clear spotlight rings on all participant tiles
  document.querySelectorAll('.video-tile.voting-now').forEach((el) => {
    el.classList.remove('voting-now');
  });

  if (data.finished) {
    activePollTurn = null;
    ui.pollTurnBanner.hidden = true;
    return;
  }

  activePollTurn = data;
  const myConnId = session?.connection?.connectionId;
  const isMyTurn = data.voterConnectionId === myConnId;

  // Highlight active voter's tile
  const tile = document.querySelector(`.video-tile[data-connection-id="${data.voterConnectionId}"]`);
  if (tile) tile.classList.add('voting-now');

  ui.pollTurnBanner.hidden = false;
  ui.pollTurnBanner.classList.toggle('my-turn', isMyTurn);
  ui.pollTurnTitle.textContent = isMyTurn
    ? `Your turn to vote: "${data.question}"`
    : `Waiting for ${data.voterName} to vote…`;
  ui.pollTurnHint.textContent = isMyTurn
    ? 'Say your option number, hold up fingers to your camera, or click an option below:'
    : 'Please hold still while they cast their voice or finger-count vote.';

  ui.pollVoteButtons.innerHTML = '';
  if (isMyTurn) {
    data.options.forEach((opt, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary';
      btn.textContent = `${idx + 1}. ${opt}`;
      btn.addEventListener('click', async () => {
        ui.pollVoteButtons.querySelectorAll('button').forEach((b) => (b.disabled = true));
        await fetch('/api/poll/vote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: currentSessionId,
            connectionId: myConnId,
            name: ui.displayNameInput.value.trim() || 'Participant',
            optionIndex: idx,
          }),
        });
      });
      ui.pollVoteButtons.appendChild(btn);
    });
  }

  renderTimerTick();
}

function renderTimerTick() {
  if (latestBoard?.timer) {
    const remainingSec = Math.max(0, Math.ceil((latestBoard.timer.endsAt - Date.now()) / 1000));
    const m = Math.floor(remainingSec / 60);
    const s = remainingSec % 60;
    ui.timerDisplay.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  if (activePollTurn?.endsAt) {
    const sec = Math.max(0, Math.ceil((activePollTurn.endsAt - Date.now()) / 1000));
    ui.pollTurnCountdown.textContent = `${sec}s`;
  }
}

setInterval(renderTimerTick, 500);

// Run immediately on page load (ES module scripts are deferred until DOM is parsed)
const meetingTools = createMeetingTools({
  getSessionId: () => currentSessionId,
  getUserName: () => ui.displayNameInput.value.trim() || 'Participant',
  onCapturePhoto: capturePhotoAndUpload,
  boardOnly: false,
});

function initWebMcp() {
  const mcpStatus = registerWebMcpTools(meetingTools);
  if (mcpStatus.supported) {
    console.log('WebMCP supported:', mcpStatus);
    ui.webmcpBadge.textContent = `WebMCP: Active (${mcpStatus.apiName})`;
    ui.webmcpBadge.className = 'badge badge-listening';
    ui.webmcpBanner.hidden = true;
  } else {
    console.log('WebMCP not supported:', mcpStatus);
    ui.webmcpBadge.textContent = 'WebMCP: Signaling Fallback';
    ui.webmcpBadge.className = 'badge badge-muted';
    ui.webmcpBanner.hidden = false;
  }
}

initWebMcp();

// Clean up Vonny only if this tab is the last human participant closing out
window.addEventListener('beforeunload', () => {
  if (isConnectorActive && currentSessionId && humanConnections.size <= 1) {
    navigator.sendBeacon(
      '/api/connector/stop',
      new Blob([JSON.stringify({ sessionId: currentSessionId })], { type: 'application/json' })
    );
  }
});