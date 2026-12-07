import { loadAuthoritativeState } from '../db/repository.js';
import { getTopic } from '../content/topics.js';

export function buildAssessmentReport(db, sessionId) {
  const state = loadAuthoritativeState(db, sessionId);
  if (!state) return null;

  const topic = getTopic(state.topicId);
  if (!topic) return null;

  const totalPuzzles = state.puzzles.length;
  const solvedPuzzles = state.puzzles.filter((p) => p.status === 'solved').length;
  const independentSolves = state.puzzles.filter((p) => p.status === 'solved' && p.solvedIndependently).length;
  const totalAttempts = state.puzzles.reduce((sum, p) => sum + p.attemptsCount, 0);
  const totalHintsUsed = state.puzzles.reduce((sum, p) => sum + p.hintLevel, 0);

  const conceptBreakdown = topic.concepts.map((c) => {
    const mem = state.educationalMemory.find((m) => m.conceptId === c.id);
    return {
      conceptId: c.id,
      objectiveId: c.objectiveId,
      title: c.title,
      sourceRef: c.sourceRef,
      status: mem ? mem.status : 'not_yet_encountered',
    };
  });

  const masteredCount = conceptBreakdown.filter((c) => c.status === 'mastered').length;

  return {
    sessionId: state.sessionId,
    playerName: state.playerName,
    topicId: topic.id,
    topicTitle: topic.title,
    subject: topic.subject,
    sourceDocument: topic.sourceDocument,
    sessionStatus: state.status,
    moveCount: state.moveCount,
    summary: {
      roomsCompleted: state.completedRooms.length,
      totalRooms: topic.rooms.length,
      puzzlesSolved: solvedPuzzles,
      totalPuzzles,
      independentSolves,
      totalAttempts,
      totalHintsUsed,
      cluesDiscovered: state.discoveredClues.length,
      conceptsMastered: masteredCount,
      totalConcepts: topic.concepts.length,
    },
    conceptBreakdown,
  };
}
