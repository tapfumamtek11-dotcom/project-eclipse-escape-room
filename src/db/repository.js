import crypto from 'node:crypto';
import { runInTransaction } from './database.js';
import { config } from '../config.js';
import { buildQuestList } from '../engine/questService.js';

function nowIso() {
  return new Date().toISOString();
}

export function createSessionRecord(db, { topic, playerName }) {
  const sessionId = crypto.randomUUID();
  const ts = nowIso();
  const firstRoom = topic.rooms[0];

  return runInTransaction(db, () => {
    db.prepare(
      `INSERT INTO sessions (id, topic_id, player_name, status, current_room_id, state_version, move_count, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, 1, 0, ?, ?)`
    ).run(sessionId, topic.id, playerName, firstRoom.id, ts, ts);

    db.prepare(
      `INSERT INTO session_state (session_id, unlocked_rooms_json, completed_rooms_json, visited_rooms_json, inspected_objects_json, story_flags_json, updated_at)
       VALUES (?, ?, '[]', ?, '[]', '{}', ?)`
    ).run(sessionId, JSON.stringify([firstRoom.id]), JSON.stringify([firstRoom.id]), ts);

    for (let i = 0; i < topic.rooms.length; i++) {
      const room = topic.rooms[i];
      const puzzle = room.puzzle;
      const initialStatus = i === 0 ? 'active' : 'locked';
      const initialQuestionState = i === 0 ? 'AWAITING_ANSWER' : 'LOCKED';
      db.prepare(
        `INSERT INTO puzzle_states (session_id, puzzle_id, room_id, status, question_state, attempts_count, hint_level, solved_independently, solved_at_move)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0, NULL)`
      ).run(sessionId, puzzle.puzzleId, room.id, initialStatus, initialQuestionState);
    }

    db.prepare(
      `INSERT INTO narrative_memory (session_id, move_number, room_id, role, intent, content, created_at)
       VALUES (?, 0, ?, 'narrator', 'SESSION_START', ?, ?)`
    ).run(sessionId, firstRoom.id, `${topic.introNarrative}\n\n${firstRoom.entryNarrative}`, ts);

    const eventId = crypto.randomUUID();
    const initialPayload = { topicId: topic.id, roomId: firstRoom.id, playerName };
    db.prepare(
      `INSERT INTO game_events (id, session_id, sequence, state_version, event_type, payload_json, result_status, created_at)
       VALUES (?, ?, 1, 1, 'SESSION_CREATED', ?, 'ok', ?)`
    ).run(eventId, sessionId, JSON.stringify(initialPayload), ts);

    const state = loadAuthoritativeState(db, sessionId);
    db.prepare(
      `INSERT INTO state_snapshots (session_id, sequence, state_version, snapshot_json, created_at)
       VALUES (?, 1, 1, ?, ?)`
    ).run(sessionId, JSON.stringify(state), ts);

    return state;
  });
}

export function loadAuthoritativeState(db, sessionId) {
  const session = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId);
  if (!session) return null;

  const sState = db.prepare(`SELECT * FROM session_state WHERE session_id = ?`).get(sessionId);
  const inventory = db
    .prepare(`SELECT item_id, name, description, status, acquired_at_move, consumed_at_move FROM player_inventory WHERE session_id = ? ORDER BY id ASC`)
    .all(sessionId);
  const clues = db
    .prepare(`SELECT clue_id, room_id, title, text, source_object_id, discovered_at_move FROM discovered_clues WHERE session_id = ? ORDER BY id ASC`)
    .all(sessionId);
  const puzzles = db
    .prepare(`SELECT puzzle_id, room_id, status, question_state, attempts_count, hint_level, solved_independently, solved_at_move FROM puzzle_states WHERE session_id = ? ORDER BY id ASC`)
    .all(sessionId);
  const educational = db
    .prepare(`SELECT concept_id, objective_id, status, misconception_note, updated_at FROM educational_memory WHERE session_id = ? ORDER BY id ASC`)
    .all(sessionId);
  const recentNarrative = db
    .prepare(`SELECT move_number, room_id, role, intent, content, created_at FROM narrative_memory WHERE session_id = ? ORDER BY id DESC LIMIT 16`)
    .all(sessionId)
    .reverse();

  return {
    sessionId: session.id,
    topicId: session.topic_id,
    playerName: session.player_name,
    status: session.status,
    currentRoomId: session.current_room_id,
    stateVersion: session.state_version,
    moveCount: session.move_count,
    createdAt: session.created_at,
    updatedAt: session.updated_at,
    unlockedRooms: JSON.parse(sState.unlocked_rooms_json),
    completedRooms: JSON.parse(sState.completed_rooms_json),
    visitedRooms: JSON.parse(sState.visited_rooms_json),
    inspectedObjects: JSON.parse(sState.inspected_objects_json),
    storyFlags: JSON.parse(sState.story_flags_json),
    inventory: inventory.map((row) => ({
      itemId: row.item_id,
      name: row.name,
      description: row.description,
      status: row.status,
      acquiredAtMove: row.acquired_at_move,
      consumedAtMove: row.consumed_at_move,
    })),
    discoveredClues: clues.map((row) => ({
      clueId: row.clue_id,
      roomId: row.room_id,
      title: row.title,
      text: row.text,
      sourceObjectId: row.source_object_id,
      discoveredAtMove: row.discovered_at_move,
    })),
    puzzles: puzzles.map((row) => ({
      puzzleId: row.puzzle_id,
      roomId: row.room_id,
      status: row.status,
      questionState: row.question_state || (row.status === 'solved' ? 'COMPLETED' : row.status === 'active' ? 'AWAITING_ANSWER' : 'LOCKED'),
      attemptsCount: row.attempts_count,
      hintLevel: row.hint_level,
      solvedIndependently: Boolean(row.solved_independently),
      solvedAtMove: row.solved_at_move,
    })),
    educationalMemory: educational.map((row) => ({
      conceptId: row.concept_id,
      objectiveId: row.objective_id,
      status: row.status,
      misconceptionNote: row.misconception_note,
    })),
    recentNarrative,
  };
}

export function getNextEventSequence(db, sessionId) {
  const row = db
    .prepare(`SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM game_events WHERE session_id = ?`)
    .get(sessionId);
  return Number(row.max_seq) + 1;
}

export function appendGameEvent(db, { sessionId, stateVersion, eventType, payload, resultStatus = 'ok' }) {
  const seq = getNextEventSequence(db, sessionId);
  const ts = nowIso();
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO game_events (id, session_id, sequence, state_version, event_type, payload_json, result_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, sessionId, seq, stateVersion, eventType, JSON.stringify(payload), resultStatus, ts);
  return { id, sequence: seq, stateVersion, eventType, resultStatus, createdAt: ts };
}

export function maybeSaveSnapshot(db, sessionId, sequence, force = false) {
  if (!force && sequence % config.snapshotInterval !== 0) return null;
  const state = loadAuthoritativeState(db, sessionId);
  const ts = nowIso();
  db.prepare(
    `INSERT INTO state_snapshots (session_id, sequence, state_version, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(sessionId, sequence, state.stateVersion, JSON.stringify(state), ts);
  return { sequence, stateVersion: state.stateVersion, createdAt: ts };
}

export function getIdempotentResponse(db, sessionId, key) {
  if (!key) return null;
  const row = db
    .prepare(`SELECT response_json FROM idempotency_keys WHERE session_id = ? AND idempotency_key = ?`)
    .get(sessionId, key);
  return row ? JSON.parse(row.response_json) : null;
}

export function saveIdempotentResponse(db, sessionId, key, response) {
  if (!key) return;
  db.prepare(
    `INSERT OR IGNORE INTO idempotency_keys (session_id, idempotency_key, response_json, created_at)
     VALUES (?, ?, ?, ?)`
  ).run(sessionId, key, JSON.stringify(response), nowIso());
}

export function replayAndVerifySession(db, sessionId) {
  const live = loadAuthoritativeState(db, sessionId);
  if (!live) return null;

  const snapRow = db
    .prepare(`SELECT * FROM state_snapshots WHERE session_id = ? ORDER BY sequence DESC LIMIT 1`)
    .get(sessionId);

  if (!snapRow) {
    return { valid: false, reason: 'No snapshot found', liveStateVersion: live.stateVersion };
  }

  const snapshot = JSON.parse(snapRow.snapshot_json);
  const laterEvents = db
    .prepare(`SELECT * FROM game_events WHERE session_id = ? AND sequence > ? ORDER BY sequence ASC`)
    .all(sessionId, snapRow.sequence);

  let replayedStateVersion = snapshot.stateVersion;
  let replayedMoveCount = snapshot.moveCount;
  let replayedRoom = snapshot.currentRoomId;
  const replayedUnlocked = new Set(snapshot.unlockedRooms);
  const replayedCompleted = new Set(snapshot.completedRooms);
  const replayedItems = new Set(snapshot.inventory.map((i) => i.itemId));
  const replayedClues = new Set(snapshot.discoveredClues.map((c) => c.clueId));

  for (const ev of laterEvents) {
    const payload = JSON.parse(ev.payload_json);
    replayedStateVersion = ev.state_version;
    if (typeof payload.moveCount === 'number') {
      replayedMoveCount = payload.moveCount;
    }
    if (ev.event_type === 'ROOM_ENTERED' && payload.toRoomId) {
      replayedRoom = payload.toRoomId;
    }
    if (ev.event_type === 'ROOM_UNLOCKED' && payload.roomId) {
      replayedUnlocked.add(payload.roomId);
    }
    if (ev.event_type === 'ROOM_COMPLETED' && payload.roomId) {
      replayedCompleted.add(payload.roomId);
    }
    if (ev.event_type === 'ITEM_COLLECTED' && payload.itemId) {
      replayedItems.add(payload.itemId);
    }
    if (ev.event_type === 'CLUE_DISCOVERED' && payload.clueId) {
      replayedClues.add(payload.clueId);
    }
  }

  const matches =
    replayedStateVersion === live.stateVersion &&
    replayedMoveCount === live.moveCount &&
    replayedRoom === live.currentRoomId &&
    replayedUnlocked.size === live.unlockedRooms.length &&
    replayedCompleted.size === live.completedRooms.length &&
    replayedItems.size === live.inventory.length &&
    replayedClues.size === live.discoveredClues.length;

  return {
    valid: matches,
    snapshotSequence: snapRow.sequence,
    replayedEventsCount: laterEvents.length,
    liveStateVersion: live.stateVersion,
    replayedStateVersion,
    liveMoveCount: live.moveCount,
    replayedMoveCount,
  };
}

export function toPublicState(state, topic) {
  const currentRoom = topic.rooms.find((r) => r.id === state.currentRoomId) || topic.rooms[0];
  const puzzleState = state.puzzles.find((p) => p.roomId === currentRoom.id);

  // Strip all server-private puzzle fields!
  const publicPuzzle = {
    puzzleId: currentRoom.puzzle.puzzleId,
    title: currentRoom.puzzle.title,
    type: currentRoom.puzzle.type,
    prompt: currentRoom.puzzle.description,
    status: puzzleState ? puzzleState.status : 'active',
    questionState: puzzleState ? puzzleState.questionState : 'AWAITING_ANSWER',
    attemptsCount: puzzleState ? puzzleState.attemptsCount : 0,
    hintLevel: puzzleState ? puzzleState.hintLevel : 0,
    maxHintLevel: 4,
    requiredItems: currentRoom.puzzle.requiredItems || [],
  };

  const collectedIds = new Set(state.inventory.map((i) => i.itemId));
  const publicObjects = currentRoom.objects.map((obj) => ({
    id: obj.id,
    name: obj.name,
    shortLabel: obj.shortLabel,
    collectible: Boolean(obj.collectible),
    collected: obj.collectible ? collectedIds.has(obj.itemId) : false,
    inspected: state.inspectedObjects.includes(obj.id),
  }));

  const roomSummaries = topic.rooms.map((r, idx) => {
    const pState = state.puzzles.find((p) => p.roomId === r.id);
    return {
      id: r.id,
      index: idx + 1,
      title: r.title,
      unlocked: state.unlockedRooms.includes(r.id),
      completed: state.completedRooms.includes(r.id),
      current: r.id === currentRoom.id,
      puzzleStatus: pState ? pState.status : 'locked',
    };
  });

  return {
    sessionId: state.sessionId,
    topicId: state.topicId,
    topicTitle: topic.title,
    playerName: state.playerName,
    status: state.status,
    moveCount: state.moveCount,
    stateVersion: state.stateVersion,
    currentRoom: {
      id: currentRoom.id,
      index: topic.rooms.findIndex((r) => r.id === currentRoom.id) + 1,
      totalRooms: topic.rooms.length,
      title: currentRoom.title,
      subtitle: currentRoom.subtitle,
      sceneTheme: currentRoom.sceneTheme,
      description: currentRoom.description,
      objective: currentRoom.objective,
      objects: publicObjects,
      puzzle: publicPuzzle,
    },
    rooms: roomSummaries,
    quests: buildQuestList(state, topic),
    inventory: state.inventory,
    discoveredClues: state.discoveredClues,
    educationalProgress: state.educationalMemory,
    recentNarrative: state.recentNarrative,
  };
}
