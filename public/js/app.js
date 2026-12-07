const STORAGE_KEY = 'eclipse_session_id';

const SCENE_IMAGE_BY_THEME = {
  courtyard: '/assets/ref.webp',
  hill: '/assets/ref2.webp',
  enclosure: '/assets/ref2.webp',
  valley: '/assets/ref.webp',
  hall: '/assets/ref3.webp',
  default: '/assets/ref-priority.gif',
};

let selectedTopicId = 'great-zimbabwe';
let currentState = null;
let isSubmitting = false;
let knightResetTimer = null;

const el = (id) => document.getElementById(id);

const ANIMATION_LABELS = {
  'knight_idle_chunky.gif': 'Ready',
  'knight_walk_chunky.gif': 'Exploring...',
  'knight_run_chunky.gif': 'Advancing!',
  'knight_attack_chunky.gif': 'Casting Answer...',
  'knight_jump_chunky.gif': 'Solved!',
  'knight_brace_chunky.gif': 'Guarding',
  'knight_hurt_chunky.gif': 'Try Again!',
};

function playKnightAnimation(gifFile, durationMs = 1500) {
  const sprite = el('knight-sprite');
  const label = el('knight-action-label');
  const stage = sprite?.closest('.knight-stage');
  if (!sprite || !label) return;

  if (knightResetTimer) clearTimeout(knightResetTimer);
  sprite.src = `/assets/knights/${gifFile}`;
  label.textContent = ANIMATION_LABELS[gifFile] || 'Acting';
  if (stage && gifFile !== 'knight_idle_chunky.gif') {
    stage.classList.add('acting');
    knightResetTimer = setTimeout(() => {
      sprite.src = '/assets/knights/knight_idle_chunky.gif';
      label.textContent = 'Ready';
      stage.classList.remove('acting');
    }, durationMs);
  } else if (stage) {
    stage.classList.remove('acting');
  }
}

function dismissBootOverlay() {
  const overlay = el('eclipse-boot-overlay');
  if (overlay) overlay.classList.add('hidden');
}

el('btn-skip-boot')?.addEventListener('click', dismissBootOverlay);
window.addEventListener('message', (e) => {
  if (e.data === 'eclipse-loader-done') dismissBootOverlay();
});
setTimeout(dismissBootOverlay, 7200);

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function showError(targetId, msg) {
  const node = el(targetId);
  if (!msg) {
    node.hidden = true;
    node.textContent = '';
  } else {
    node.hidden = false;
    node.textContent = msg;
  }
}

async function initLanding() {
  try {
    const { topics } = await api('/api/topics');
    const grid = el('topic-grid');
    grid.innerHTML = '';

    topics.forEach((t) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `topic-option ${t.id === selectedTopicId ? 'selected' : ''}`;
      btn.innerHTML = `<strong>${t.title}</strong><span>${t.subject} • ${t.roomCount} Chambers</span>`;
      btn.addEventListener('click', () => {
        selectedTopicId = t.id;
        document.querySelectorAll('.topic-option').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
      });
      grid.appendChild(btn);
    });

    const savedId = localStorage.getItem(STORAGE_KEY);
    if (savedId) {
      el('btn-resume-game').hidden = false;
    }
  } catch (err) {
    showError('landing-error', err.message);
  }
}

function renderGameState(state) {
  currentState = state;
  el('view-landing').hidden = true;
  el('view-game').hidden = false;
  el('session-controls').hidden = false;

  el('hud-moves').textContent = `Moves: ${state.moveCount}`;
  const completedCount = state.rooms.filter((r) => r.completed).length;
  el('hud-rooms').textContent = `Rooms: ${completedCount}/${state.rooms.length}`;

  // Room stepper (clicking any room/quest opens its Retro Quest Information Popup)
  const stepper = el('room-stepper');
  stepper.innerHTML = '';
  state.rooms.forEach((r) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `room-step ${r.unlocked ? 'unlocked' : ''} ${r.current ? 'current' : ''} ${r.completed ? 'completed' : ''}`;
    const icon = r.completed ? '✓' : r.unlocked ? '●' : '🔒';
    btn.textContent = `${icon} ${r.title}`;
    btn.addEventListener('click', () => openQuestModal(`${r.id}-quest`));
    stepper.appendChild(btn);
  });

  // Quest Board in sidebar (synchronised with backend state)
  const quests = state.quests || [];
  const completedQuests = quests.filter((q) => q.status === 'COMPLETED').length;
  el('quest-count').textContent = `${completedQuests}/${quests.length}`;
  const questBoard = el('quest-board-list');
  questBoard.innerHTML = '';
  quests.forEach((q) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `quest-card-item status-${q.status}`;
    const icon = q.status === 'COMPLETED' ? '✓' : q.status === 'LOCKED' ? '🔒' : '◆';
    btn.innerHTML = `
      <div class="quest-card-row">
        <span class="quest-card-title">${icon} ${q.title}</span>
        <span class="quest-mini-status">${q.status}</span>
      </div>
      <span class="quest-card-sub">${q.room_title} • ${q.question_state}</span>
    `;
    btn.addEventListener('click', () => openQuestModal(q.quest_id));
    li.appendChild(btn);
    questBoard.appendChild(li);
  });

  // Scene
  const room = state.currentRoom;
  el('scene-image').src = SCENE_IMAGE_BY_THEME[room.sceneTheme] || SCENE_IMAGE_BY_THEME.default;
  el('room-badge').textContent = `Chamber ${room.index} of ${room.totalRooms}`;
  el('room-title').textContent = room.title;
  el('room-subtitle').textContent = room.subtitle;
  el('room-description').textContent = room.description;
  el('sidebar-objective').textContent = room.objective;

  // Objects
  const objList = el('objects-list');
  objList.innerHTML = '';
  room.objects.forEach((obj) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `obj-chip ${obj.inspected ? 'inspected' : ''}`;
    if (obj.collectible && !obj.collected) {
      btn.textContent = `+ Collect ${obj.shortLabel}`;
      btn.addEventListener('click', () => sendCommand(`pick up ${obj.name}`));
    } else {
      btn.textContent = `${obj.inspected ? '✓ ' : '🔍 '}${obj.shortLabel}`;
      btn.addEventListener('click', () => sendCommand(`inspect ${obj.name}`));
    }
    objList.appendChild(btn);
  });

  // Puzzle
  const puzzle = room.puzzle;
  el('puzzle-title').textContent = puzzle.title;
  el('puzzle-prompt').textContent = puzzle.prompt;
  el('puzzle-status-pill').textContent = puzzle.status === 'solved' ? 'Solved ✓' : 'Active';
  el('puzzle-question-state').textContent = puzzle.questionState || 'AWAITING_ANSWER';
  el('puzzle-attempts-pill').textContent = `Attempts: ${puzzle.attemptsCount}`;
  el('puzzle-hint-pill').textContent = `Hints: ${puzzle.hintLevel}/${puzzle.maxHintLevel}`;
  el('btn-request-hint').disabled = puzzle.status === 'solved' || puzzle.hintLevel >= puzzle.maxHintLevel;

  // Inventory
  el('inventory-count').textContent = String(state.inventory.length);
  const invList = el('inventory-list');
  invList.innerHTML = '';
  if (state.inventory.length === 0) {
    invList.innerHTML = '<li class="muted-text">No items collected yet.</li>';
  } else {
    state.inventory.forEach((item) => {
      const li = document.createElement('li');
      li.innerHTML = `<strong>${item.name}</strong> (${item.status})<br><span class="muted-text">${item.description}</span>`;
      invList.appendChild(li);
    });
  }

  // Clue Journal
  el('clue-count').textContent = String(state.discoveredClues.length);
  const clueList = el('clue-list');
  clueList.innerHTML = '';
  if (state.discoveredClues.length === 0) {
    clueList.innerHTML = '<li class="muted-text">Inspect objects to discover clues.</li>';
  } else {
    state.discoveredClues.forEach((c) => {
      const li = document.createElement('li');
      li.innerHTML = `<strong>${c.title}</strong><br><span class="muted-text">${c.text}</span>`;
      clueList.appendChild(li);
    });
  }

  // Narrative log
  const log = el('narrative-log');
  log.innerHTML = '';
  state.recentNarrative.forEach((entry) => {
    const div = document.createElement('div');
    div.className = `msg ${entry.role === 'player' ? 'msg-player' : 'msg-narrator'}`;
    div.textContent = entry.content;
    log.appendChild(div);
  });
  log.scrollTop = log.scrollHeight;
}

async function startNewGame() {
  showError('landing-error', '');
  const playerName = el('player-name-input').value.trim() || 'Explorer';
  try {
    const { state } = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ topicId: selectedTopicId, playerName }),
    });
    localStorage.setItem(STORAGE_KEY, state.sessionId);
    renderGameState(state);
  } catch (err) {
    showError('landing-error', err.message);
  }
}

async function resumeGame() {
  const savedId = localStorage.getItem(STORAGE_KEY);
  if (!savedId) return;
  try {
    const { state } = await api(`/api/sessions/${savedId}`);
    renderGameState(state);
  } catch {
    localStorage.removeItem(STORAGE_KEY);
    el('btn-resume-game').hidden = true;
    showError('landing-error', 'Previous session expired or not found. Please start a new adventure.');
  }
}

async function sendCommand(rawInput) {
  if (!currentState || isSubmitting) return;
  const input = rawInput.trim();
  if (!input) return;

  isSubmitting = true;
  showError('game-error', '');
  el('btn-send-cmd').disabled = true;
  el('command-input').disabled = true;
  el('processing-indicator').hidden = false;
  el('puzzle-question-state').textContent = 'EVALUATING';
  playKnightAnimation(
    /^(inspect|look|pick up|take|collect)/i.test(input) ? 'knight_walk_chunky.gif' : 'knight_attack_chunky.gif',
    3000
  );

  try {
    const idempotencyKey = `${currentState.stateVersion}-${Date.now()}`;
    const result = await api(`/api/sessions/${currentState.sessionId}/action`, {
      method: 'POST',
      body: JSON.stringify({ input, idempotencyKey }),
    });
    renderGameState(result.state);
    if (result.animation) {
      playKnightAnimation(result.animation, 1600);
    }
    el('command-input').value = '';
  } catch (err) {
    showError('game-error', err.message);
    if (currentState?.currentRoom?.puzzle?.questionState) {
      el('puzzle-question-state').textContent = currentState.currentRoom.puzzle.questionState;
    }
  } finally {
    isSubmitting = false;
    el('btn-send-cmd').disabled = false;
    el('command-input').disabled = false;
    el('processing-indicator').hidden = true;
    el('command-input').focus();
  }
}

async function openAssessmentModal() {
  if (!currentState) return;
  try {
    const { assessment } = await api(`/api/sessions/${currentState.sessionId}/assessment`);
    const s = assessment.summary;
    const rows = assessment.conceptBreakdown
      .map(
        (c) =>
          `<li><strong>${c.title}</strong> — <em>${c.status}</em><br><span class="muted-text">${c.sourceRef}</span></li>`
      )
      .join('');

    el('assessment-body').innerHTML = `
      <p><strong>Topic:</strong> ${assessment.topicTitle} (${assessment.subject})</p>
      <div class="stat-grid">
        <div class="stat-box"><strong>${s.roomsCompleted}/${s.totalRooms}</strong><span>Rooms</span></div>
        <div class="stat-box"><strong>${s.independentSolves}/${s.totalPuzzles}</strong><span>Independent Solves</span></div>
        <div class="stat-box"><strong>${s.totalHintsUsed}</strong><span>Hints Used</span></div>
      </div>
      <h3>Syllabus Concept Mastery</h3>
      <ul class="clue-list">${rows}</ul>
    `;
    el('modal-assessment').showModal();
  } catch (err) {
    showError('game-error', err.message);
  }
}

async function fetchDevInspector() {
  if (!currentState) return;
  const token = el('dev-token-input').value.trim();
  try {
    const data = await api(`/api/dev/sessions/${currentState.sessionId}/inspect`, {
      headers: { 'x-dev-token': token },
    });
    el('inspector-output').textContent = JSON.stringify(data.inspector, null, 2);
  } catch (err) {
    el('inspector-output').textContent = `Error: ${err.message}`;
  }
}

async function handleRestart() {
  if (!currentState) return;
  if (!window.confirm('Restart this adventure from Chamber 1?')) return;
  try {
    const { state } = await api(`/api/sessions/${currentState.sessionId}/reset`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    });
    localStorage.setItem(STORAGE_KEY, state.sessionId);
    renderGameState(state);
  } catch (err) {
    showError('game-error', err.message);
  }
}

// Event Wiring
let activeModalQuestId = null;

async function openQuestModal(questId) {
  if (!currentState) return;
  try {
    const { quest } = await api(`/api/sessions/${currentState.sessionId}/quests/${questId}`);
    activeModalQuestId = quest.quest_id;

    el('quest-modal-id').textContent = `${quest.quest_id.toUpperCase()} • ${quest.room_title}`;
    el('quest-modal-title').textContent = quest.title;
    el('quest-modal-status').textContent = quest.status;
    el('quest-modal-location').textContent = `📍 ${quest.room_title}`;
    el('quest-modal-difficulty').textContent = `★ Difficulty ${quest.difficulty}/3`;
    el('quest-modal-duration').textContent = `⏱ ${quest.estimated_duration}`;
    el('quest-modal-desc').textContent = quest.description;
    el('quest-modal-context').textContent = quest.narrative_context;
    el('quest-modal-objective').textContent = (quest.objectives || []).join(' ');
    el('quest-modal-learning').textContent = quest.learning_objective;

    el('quest-modal-prereqs').innerHTML = (quest.prerequisites || []).map((p) => `<li>${p}</li>`).join('');
    el('quest-modal-rewards').innerHTML = (quest.rewards || []).map((r) => `<li>${r}</li>`).join('');
    el('quest-modal-qstate').textContent = `Question State: ${quest.question_state}`;
    el('quest-modal-attempts').textContent = `Attempts: ${quest.attempts_count}`;
    el('quest-modal-hints').textContent = `Hints: ${quest.hint_level}/4`;

    const actionBtn = el('quest-modal-action-btn');
    const lockedNote = el('quest-modal-locked-note');

    if (quest.status === 'LOCKED') {
      actionBtn.hidden = true;
      lockedNote.hidden = false;
      lockedNote.textContent = `Locked — Complete prerequisite first: ${(quest.prerequisites || []).join('; ')}`;
    } else {
      actionBtn.hidden = false;
      lockedNote.hidden = true;
      const labelMap = {
        AVAILABLE: 'START QUEST',
        ACTIVE: 'CONTINUE QUEST',
        IN_PROGRESS: 'RESUME QUEST',
        COMPLETED: 'VIEW COMPLETED QUEST',
      };
      actionBtn.textContent = labelMap[quest.status] || 'CONTINUE QUEST';
    }

    const dlg = el('modal-quest');
    dlg.classList.remove('closing');
    if (!dlg.open) dlg.showModal();
  } catch (err) {
    showError('game-error', err.message);
  }
}

function closeQuestModal() {
  const dlg = el('modal-quest');
  if (!dlg || !dlg.open) return;
  dlg.classList.add('closing');
  setTimeout(() => {
    dlg.classList.remove('closing');
    dlg.close();
  }, 160);
}

async function handleQuestModalAction() {
  if (!currentState || !activeModalQuestId) return;
  try {
    const res = await api(`/api/sessions/${currentState.sessionId}/quests/${activeModalQuestId}/start`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    closeQuestModal();
    renderGameState(res.state);
    playKnightAnimation('knight_run_chunky.gif', 1200);
  } catch (err) {
    showError('game-error', err.message);
  }
}

el('btn-quest-board')?.addEventListener('click', () => {
  if (currentState) openQuestModal(`${currentState.currentRoom.id}-quest`);
});
el('btn-active-quest-info')?.addEventListener('click', () => {
  if (currentState) openQuestModal(`${currentState.currentRoom.id}-quest`);
});
el('close-quest-modal')?.addEventListener('click', closeQuestModal);
el('quest-modal-action-btn')?.addEventListener('click', handleQuestModalAction);
el('modal-quest')?.addEventListener('click', (e) => {
  if (e.target === el('modal-quest')) closeQuestModal();
});

el('btn-home')?.addEventListener('click', () => {
  el('view-game').hidden = true;
  el('session-controls').hidden = true;
  el('view-landing').hidden = false;
});
el('btn-start-game').addEventListener('click', startNewGame);
el('btn-resume-game').addEventListener('click', resumeGame);
el('btn-request-hint').addEventListener('click', () => sendCommand('hint'));
el('btn-assessment').addEventListener('click', openAssessmentModal);
el('close-assessment').addEventListener('click', () => el('modal-assessment').close());
el('btn-dev-inspector').addEventListener('click', () => el('modal-inspector').showModal());
el('close-inspector').addEventListener('click', () => el('modal-inspector').close());
el('btn-fetch-inspect').addEventListener('click', fetchDevInspector);
el('btn-restart').addEventListener('click', handleRestart);

el('command-form').addEventListener('submit', (e) => {
  e.preventDefault();
  sendCommand(el('command-input').value);
});

document.querySelectorAll('.chip-cmd').forEach((chip) => {
  chip.addEventListener('click', () => sendCommand(chip.dataset.cmd));
});

// Auto-resume if session ID exists in localStorage
initLanding().then(() => {
  if (localStorage.getItem(STORAGE_KEY)) {
    resumeGame();
  }
});
