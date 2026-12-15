import {
  createMeetingTools,
  registerWebMcpTools,
  downloadRecapMarkdown,
} from './webmcp-tools.js';

const params = new URLSearchParams(window.location.search);
const sessionId = params.get('sessionId');

const ui = {
  webmcpBanner: document.getElementById('webmcpBanner'),
  dismissBannerBtn: document.getElementById('dismissBannerBtn'),
  connectionBadge: document.getElementById('connectionBadge'),
  exportRecapBtn: document.getElementById('exportRecapBtn'),
  statusMsg: document.getElementById('statusMsg'),
  timerBox: document.getElementById('timerBox'),
  timerLabel: document.getElementById('timerLabel'),
  timerDisplay: document.getElementById('timerDisplay'),
  pollCard: document.getElementById('pollCard'),
  pollQuestion: document.getElementById('pollQuestion'),
  pollStatusBadge: document.getElementById('pollStatusBadge'),
  pollResults: document.getElementById('pollResults'),
  addNoteForm: document.getElementById('addNoteForm'),
  noteTypeSelect: document.getElementById('noteTypeSelect'),
  noteTextInput: document.getElementById('noteTextInput'),
  boardItemsList: document.getElementById('boardItemsList'),
  boardPhotosGrid: document.getElementById('boardPhotosGrid'),
};

let latestBoard = null;

ui.dismissBannerBtn.addEventListener('click', () => {
  ui.webmcpBanner.hidden = true;
});

function setStatus(msg, isError = false) {
  ui.statusMsg.textContent = msg;
  ui.statusMsg.classList.toggle('error', isError);
}

function loadCachedBoard(id) {
  try {
    const raw = localStorage.getItem(`vonny_board_${id}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function renderBoard(board) {
  latestBoard = board;
  try {
    localStorage.setItem(`vonny_board_${board.sessionId}`, JSON.stringify(board));
  } catch {
    // Ignore storage quota errors
  }

  ui.boardItemsList.innerHTML = '';
  if (!board.items || board.items.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-state';
    li.textContent = 'No sticky notes or action items yet.';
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
        await fetch(`/api/board/${encodeURIComponent(sessionId)}/action`, {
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

  ui.boardPhotosGrid.innerHTML = '';
  if (!board.photos || board.photos.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty-state';
    p.textContent = 'No snapshots captured yet.';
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

  if (board.timer) {
    ui.timerBox.hidden = false;
    ui.timerLabel.textContent = board.timer.label || 'Meeting Timer';
    renderTimerTick();
  } else {
    ui.timerBox.hidden = true;
  }

  if (board.poll) {
    ui.pollCard.hidden = false;
    ui.pollQuestion.textContent = board.poll.question;
    ui.pollStatusBadge.textContent = board.poll.status.toUpperCase();
    ui.pollResults.innerHTML = '';

    const votes = Object.values(board.poll.votes || {});
    const total = Math.max(1, votes.length);

    board.poll.options.forEach((opt, idx) => {
      const count = votes.filter((v) => v.optionIndex === idx).length;
      const pct = Math.round((count / total) * 100);

      const row = document.createElement('div');
      row.className = 'poll-row';
      const top = document.createElement('div');
      top.className = 'poll-row-top';
      top.textContent = `${idx + 1}. ${opt} — ${count} vote${count === 1 ? '' : 's'}`;

      const barWrap = document.createElement('div');
      barWrap.className = 'poll-bar-wrap';
      const bar = document.createElement('div');
      bar.className = 'poll-bar';
      bar.style.width = `${count ? pct : 0}%`;
      barWrap.appendChild(bar);

      row.appendChild(top);
      row.appendChild(barWrap);
      ui.pollResults.appendChild(row);
    });
  } else {
    ui.pollCard.hidden = true;
  }
}

function renderTimerTick() {
  if (!latestBoard?.timer) return;
  const remainingSec = Math.max(0, Math.ceil((latestBoard.timer.endsAt - Date.now()) / 1000));
  const m = Math.floor(remainingSec / 60);
  const s = remainingSec % 60;
  ui.timerDisplay.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function init() {
  if (!sessionId) {
    setStatus('Missing ?sessionId= parameter. Scan the QR code inside an active meeting.', true);
    ui.connectionBadge.textContent = 'NO SESSION';
    return;
  }

  // Register companion WebMCP tools (add_sticky_note & complete_action_item)
  const tools = createMeetingTools({
    sessionId,
    getUserName: () => 'Companion Board',
    boardOnly: true,
  });
  const mcp = registerWebMcpTools(tools);
  if (!mcp.supported) {
    ui.webmcpBanner.hidden = false;
  }

  // 1. Hydrate from server, or fall back to cached copy if meeting already ended
  try {
    const res = await fetch(`/api/board/${encodeURIComponent(sessionId)}`);
    if (res.ok) {
      renderBoard(await res.json());
    }
  } catch {
    const cached = loadCachedBoard(sessionId);
    if (cached) {
      renderBoard(cached);
      setStatus('Showing saved local copy of the board. You can still export the recap.');
    }
  }

  // 2. Join Vonage session as subscriber-only to stream live Signals (no media published)
  try {
    const tokenRes = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/token?role=subscriber&name=CompanionBoard`
    );
    if (!tokenRes.ok) throw new Error('Could not obtain subscriber token');
    const { applicationId, token } = await tokenRes.json();

    const session = OT.initSession(applicationId, sessionId);
    session.on('signal:board_update', (event) => {
      renderBoard(JSON.parse(event.data));
    });
    session.on('sessionDisconnected', () => {
      ui.connectionBadge.textContent = 'OFFLINE (SAVED)';
      ui.connectionBadge.className = 'badge badge-muted';
      setStatus('Meeting ended. Your board is cached locally—tap Export Recap (.md) to keep it.');
    });

    session.connect(token, (err) => {
      if (err) {
        ui.connectionBadge.textContent = 'OFFLINE';
        setStatus('Connected in offline recap mode.', true);
        return;
      }
      ui.connectionBadge.textContent = 'LIVE SYNC';
      ui.connectionBadge.className = 'badge badge-listening';
      setStatus(`Synced live to session …${sessionId.slice(-10)}.`);
    });
  } catch (err) {
    ui.connectionBadge.textContent = 'OFFLINE';
    setStatus(`Live sync unavailable (${err.message}). Cached board remains exportable.`, true);
  }
}

ui.addNoteForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = ui.noteTextInput.value.trim();
  if (!text || !sessionId) return;

  await fetch(`/api/board/${encodeURIComponent(sessionId)}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tool: 'add_sticky_note',
      args: {
        type: ui.noteTypeSelect.value,
        text,
        source: 'Companion Board',
      },
    }),
  });
  ui.noteTextInput.value = '';
});

ui.exportRecapBtn.addEventListener('click', () => {
  const board = latestBoard || loadCachedBoard(sessionId);
  if (board) downloadRecapMarkdown(board);
});

setInterval(renderTimerTick, 500);
init();