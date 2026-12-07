import { runInTransaction } from '../db/database.js';
import {
  appendGameEvent,
  loadAuthoritativeState,
  maybeSaveSnapshot,
  toPublicState,
} from '../db/repository.js';
import { getTopic } from '../content/topics.js';

export function buildQuestList(state, topic) {
  return topic.rooms.map((room, idx) => {
    const pState = state.puzzles.find((p) => p.roomId === room.id);
    const isUnlocked = state.unlockedRooms.includes(room.id);
    const isCompleted = state.completedRooms.includes(room.id);
    const isCurrent = state.currentRoomId === room.id;

    let status = 'LOCKED';
    if (isCompleted) status = 'COMPLETED';
    else if (isCurrent && (pState?.attemptsCount > 0 || pState?.hintLevel > 0)) status = 'IN_PROGRESS';
    else if (isCurrent) status = 'ACTIVE';
    else if (isUnlocked) status = 'AVAILABLE';

    const conceptId = room.puzzle.conceptIds?.[0];
    const concept = topic.concepts.find((c) => c.id === conceptId);

    const prereqRooms = idx > 0 ? [`Complete "${topic.rooms[idx - 1].title}"`] : ['None — Starting Quest'];
    const prereqItems = (room.puzzle.requiredItems || []).map((itemId) => `Required Item: ${itemId.replace('item-', '')}`);

    const collectibles = room.objects.filter((o) => o.collectible).map((o) => `Item: ${o.name}`);
    const clues = room.objects.filter((o) => o.clue).map((o) => `Clue: ${o.clue.title}`);
    const nextUnlock =
      idx + 1 < topic.rooms.length
        ? [`Unlocks "${topic.rooms[idx + 1].title}"`]
        : ['Completes Adventure & Unlocks Learning Report'];

    let availableActions = [];
    if (status === 'AVAILABLE') availableActions = ['START_QUEST'];
    else if (status === 'ACTIVE') availableActions = ['CONTINUE_QUEST'];
    else if (status === 'IN_PROGRESS') availableActions = ['RESUME_QUEST'];
    else if (status === 'COMPLETED') availableActions = ['VIEW_COMPLETED_QUEST'];

    return {
      quest_id: `${room.id}-quest`,
      title: room.puzzle.title,
      description: room.description,
      narrative_context: room.entryNarrative,
      room_id: room.id,
      room_index: idx + 1,
      room_title: room.title,
      learning_objective: concept ? `${concept.title} (${concept.sourceRef})` : topic.subject,
      prerequisites: [...prereqRooms, ...prereqItems],
      difficulty: room.puzzle.difficulty || 1,
      estimated_duration: `${2 + (room.puzzle.difficulty || 1)} min`,
      objectives: [room.objective],
      rewards: [...collectibles, ...clues, ...nextUnlock],
      status,
      question_state: pState?.questionState || (isUnlocked ? 'READY' : 'LOCKED'),
      attempts_count: pState?.attemptsCount || 0,
      hint_level: pState?.hintLevel || 0,
      available_actions: availableActions,
    };
  });
}

export function getQuestDetails(db, sessionId, questId) {
  const state = loadAuthoritativeState(db, sessionId);
  if (!state) return { error: 'Session not found', status: 404 };
  const topic = getTopic(state.topicId);
  if (!topic) return { error: 'Topic not found', status: 500 };

  const quests = buildQuestList(state, topic);
  const quest = quests.find((q) => q.quest_id === questId || q.room_id === questId);
  if (!quest) return { error: 'Quest not found', status: 404 };
  return { quest };
}

export function startOrResumeQuest(db, sessionId, questId) {
  const state = loadAuthoritativeState(db, sessionId);
  if (!state) return { error: 'Session not found', status: 404 };
  const topic = getTopic(state.topicId);
  if (!topic) return { error: 'Topic not found', status: 500 };

  const quests = buildQuestList(state, topic);
  const quest = quests.find((q) => q.quest_id === questId || q.room_id === questId);
  if (!quest) return { error: 'Quest not found', status: 404 };

  if (quest.status === 'LOCKED') {
    return {
      error: `Quest "${quest.title}" is locked. Prerequisite: ${quest.prerequisites.join('; ')}`,
      status: 403,
    };
  }

  return runInTransaction(db, () => {
    const ts = new Date().toISOString();
    const nextVer = state.stateVersion + 1;
    const visitedSet = new Set(state.visitedRooms);
    visitedSet.add(quest.room_id);

    db.prepare(`UPDATE sessions SET current_room_id = ?, state_version = ?, updated_at = ? WHERE id = ?`).run(
      quest.room_id,
      nextVer,
      ts,
      sessionId
    );
    db.prepare(`UPDATE session_state SET visited_rooms_json = ?, updated_at = ? WHERE session_id = ?`).run(
      JSON.stringify([...visitedSet]),
      ts,
      sessionId
    );

    const room = topic.rooms.find((r) => r.id === quest.room_id);
    if (quest.status !== 'COMPLETED') {
      db.prepare(
        `UPDATE puzzle_states SET question_state = 'AWAITING_ANSWER'
         WHERE session_id = ? AND puzzle_id = ? AND question_state != 'COMPLETED'`
      ).run(sessionId, room.puzzle.puzzleId);
    }

    const ev = appendGameEvent(db, {
      sessionId,
      stateVersion: nextVer,
      eventType: 'QUEST_ACTIVATED',
      payload: { questId: quest.quest_id, roomId: quest.room_id, moveCount: state.moveCount },
    });
    maybeSaveSnapshot(db, sessionId, ev.sequence, true);

    const updated = loadAuthoritativeState(db, sessionId);
    const updatedQuests = buildQuestList(updated, topic);
    const updatedQuest = updatedQuests.find((q) => q.quest_id === quest.quest_id);
    return {
      quest: updatedQuest,
      state: toPublicState(updated, topic),
    };
  });
}
