import { runInTransaction } from '../db/database.js';
import {
  appendGameEvent,
  getIdempotentResponse,
  loadAuthoritativeState,
  maybeSaveSnapshot,
  saveIdempotentResponse,
  toPublicState,
} from '../db/repository.js';
import { getTopic } from '../content/topics.js';
import { detectAnswerExtractionAttempt, buildSafeRefusalMessage } from './security.js';
import { parseIntentDeterministic } from './intentParser.js';
import { evaluatePuzzleAnswer } from './puzzleValidator.js';
import { callLlmJson, generateDynamicChamberReply } from '../ai/provider.js';

function nowIso() {
  return new Date().toISOString();
}

function findEducationalAnswer({ question, topic, state }) {
  const q = question.toLowerCase();
  const matchingConcepts = topic.concepts.filter((c) => {
    const words = `${c.title} ${c.summary}`.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    return words.some((w) => q.includes(w));
  });

  if (matchingConcepts.length > 0) {
    const c = matchingConcepts[0];
    return {
      concept: c,
      text: `${c.title}: ${c.summary} (Source: ${c.sourceRef})`,
    };
  }

  const matchingClues = state.discoveredClues.filter((cl) =>
    cl.title.toLowerCase().split(/\W+/).some((w) => w.length > 3 && q.includes(w))
  );
  if (matchingClues.length > 0) {
    return {
      concept: null,
      text: `From your Clue Journal (${matchingClues[0].title}): ${matchingClues[0].text}`,
    };
  }

  return {
    concept: null,
    text: `In ${topic.title} (${topic.subject}), inspect objects in the room to gather source-grounded facts, or ask about a specific concept from ${topic.sourceDocument}.`,
  };
}

export async function executeTurn(db, { sessionId, input, idempotencyKey }) {
  if (idempotencyKey) {
    const cached = getIdempotentResponse(db, sessionId, idempotencyKey);
    if (cached) return cached;
  }

  const initialState = loadAuthoritativeState(db, sessionId);
  if (!initialState) {
    return { error: 'Session not found', status: 404 };
  }

  const topic = getTopic(initialState.topicId);
  if (!topic) {
    return { error: 'Topic configuration missing', status: 500 };
  }

  const currentRoom = topic.rooms.find((r) => r.id === initialState.currentRoomId) || topic.rooms[0];

  // 1. Security & anti-leakage boundary
  const securityCheck = detectAnswerExtractionAttempt(input);
  if (securityCheck.blocked) {
    const result = runInTransaction(db, () => {
      const ts = nowIso();
      const nextMove = initialState.moveCount + 1;
      const nextVer = initialState.stateVersion + 1;
      const refusal = buildSafeRefusalMessage(currentRoom.title);

      db.prepare(`UPDATE sessions SET move_count = ?, state_version = ?, updated_at = ? WHERE id = ?`).run(
        nextMove,
        nextVer,
        ts,
        sessionId
      );
      db.prepare(
        `INSERT INTO narrative_memory (session_id, move_number, room_id, role, intent, content, created_at)
         VALUES (?, ?, ?, 'player', 'SECURITY_BLOCKED', ?, ?)`
      ).run(sessionId, nextMove, currentRoom.id, input, ts);
      db.prepare(
        `INSERT INTO narrative_memory (session_id, move_number, room_id, role, intent, content, created_at)
         VALUES (?, ?, ?, 'system', 'SECURITY_BLOCKED', ?, ?)`
      ).run(sessionId, nextMove, currentRoom.id, refusal, ts);

      const ev = appendGameEvent(db, {
        sessionId,
        stateVersion: nextVer,
        eventType: 'SECURITY_INTERCEPT',
        payload: { moveCount: nextMove, reason: securityCheck.reason },
        resultStatus: 'blocked',
      });
      maybeSaveSnapshot(db, sessionId, ev.sequence, false);

      const updated = loadAuthoritativeState(db, sessionId);
      return {
        intent: 'SECURITY_BLOCKED',
        narrative: refusal,
        status: 'blocked',
        state: toPublicState(updated, topic),
        events: [ev],
      };
    });
    if (idempotencyKey) saveIdempotentResponse(db, sessionId, idempotencyKey, result);
    return result;
  }

  // 2. Parse intent
  const parsed = parseIntentDeterministic({
    input,
    room: currentRoom,
    inventory: initialState.inventory,
    storyFlags: initialState.storyFlags,
  });

  // Optional LLM educational phrasing enhancement (never mutates state)
  let llmEduPolish = null;
  if (parsed.intent === 'ASK_EDUCATIONAL_QUESTION') {
    const edu = findEducationalAnswer({ question: input, topic, state: initialState });
    const aiReply = await callLlmJson({
      systemPrompt:
        'You are an O-Level educational tutor in an escape room. Explain ONLY using the provided syllabus fact. NEVER reveal any puzzle answers or solutions. Keep under 3 sentences.',
      userPrompt: `Question: ${input}\nApproved Fact: ${edu.text}`,
    });
    if (aiReply) llmEduPolish = aiReply;
  }

  // 3. Deterministic transaction
  const result = runInTransaction(db, () => {
    const ts = nowIso();
    const nextMove = initialState.moveCount + 1;
    const nextVer = initialState.stateVersion + 1;
    const storyFlags = { ...initialState.storyFlags };
    const inspectedSet = new Set(initialState.inspectedObjects);
    const unlockedSet = new Set(initialState.unlockedRooms);
    const completedSet = new Set(initialState.completedRooms);
    const visitedSet = new Set(initialState.visitedRooms);

    let nextRoomId = currentRoom.id;
    let sessionStatus = initialState.status;
    let narrative = '';
    let actionStatus = 'ok';
    let forceSnapshot = false;
    const events = [];

    const activePuzzleState = initialState.puzzles.find((p) => p.roomId === currentRoom.id);

    switch (parsed.intent) {
      case 'HELP': {
        narrative =
          'Commands you can type naturally: "look around", "inspect <object>", "pick up <item>", ' +
          '"use <item>", "hint", "what did the <clue> say?", "inventory", "objective", "go back" / "go next", ' +
          '"explain <concept>", or type your answer directly to solve the chamber puzzle.';
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'HELP_VIEWED',
            payload: { moveCount: nextMove },
          })
        );
        break;
      }

      case 'LOOK': {
        const objList = currentRoom.objects.map((o) => o.name).join(', ');
        narrative = `${currentRoom.description}\n\nVisible objects: ${objList}.\nActive challenge: ${currentRoom.puzzle.description}`;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'ROOM_LOOKED',
            payload: { moveCount: nextMove, roomId: currentRoom.id },
          })
        );
        break;
      }

      case 'CHECK_INVENTORY': {
        if (initialState.inventory.length === 0) {
          narrative = 'Your inventory is currently empty. Inspect rooms carefully for collectible items.';
        } else {
          const lines = initialState.inventory.map((i) => `• ${i.name} (${i.status}): ${i.description}`);
          narrative = `Inventory:\n${lines.join('\n')}`;
        }
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'INVENTORY_CHECKED',
            payload: { moveCount: nextMove },
          })
        );
        break;
      }

      case 'CHECK_OBJECTIVE': {
        narrative = `Current Chamber: ${currentRoom.title}\nObjective: ${currentRoom.objective}\nRooms completed: ${completedSet.size}/${topic.rooms.length}.`;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'OBJECTIVE_CHECKED',
            payload: { moveCount: nextMove },
          })
        );
        break;
      }

      case 'RECALL_CLUE': {
        if (initialState.discoveredClues.length === 0) {
          narrative = 'Your Clue Journal is empty so far. Inspect objects around the room to record clues.';
        } else {
          const q = (parsed.query || '').toLowerCase();
          const filtered = initialState.discoveredClues.filter((c) =>
            `${c.title} ${c.text}`.toLowerCase().split(/\W+/).some((w) => w.length > 3 && q.includes(w))
          );
          const list = filtered.length > 0 ? filtered : initialState.discoveredClues;
          narrative = `Clue Journal (${list.length} shown):\n` + list.map((c) => `• [${c.title}] ${c.text}`).join('\n');
        }
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'CLUES_RECALLED',
            payload: { moveCount: nextMove, count: initialState.discoveredClues.length },
          })
        );
        break;
      }

      case 'INSPECT': {
        const target = currentRoom.objects.find((o) => o.id === parsed.targetId);
        if (!target) {
          actionStatus = 'clarify';
          const names = currentRoom.objects.map((o) => o.name).join(', ');
          narrative = `I could not find "${parsed.rawTarget || 'that'}" in ${currentRoom.title}. Try inspecting: ${names}.`;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'INSPECT_MISS',
              payload: { moveCount: nextMove, rawTarget: parsed.rawTarget },
              resultStatus: 'clarify',
            })
          );
          break;
        }

        storyFlags.lastTargetId = target.id;
        inspectedSet.add(target.id);
        narrative = `${target.name}: ${target.inspectText}`;

        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'OBJECT_INSPECTED',
            payload: { moveCount: nextMove, objectId: target.id, roomId: currentRoom.id },
          })
        );

        if (target.clue) {
          const info = db
            .prepare(
              `INSERT OR IGNORE INTO discovered_clues (session_id, clue_id, room_id, title, text, source_object_id, discovered_at_move)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              sessionId,
              target.clue.clueId,
              currentRoom.id,
              target.clue.title,
              target.clue.text,
              target.id,
              nextMove
            );
          if (info.changes > 0) {
            narrative += `\n\n[Clue recorded in Journal: ${target.clue.title}]`;
            events.push(
              appendGameEvent(db, {
                sessionId,
                stateVersion: nextVer,
                eventType: 'CLUE_DISCOVERED',
                payload: { moveCount: nextMove, clueId: target.clue.clueId, roomId: currentRoom.id },
              })
            );
          }
        }
        break;
      }

      case 'COLLECT': {
        const target = currentRoom.objects.find((o) => o.id === parsed.targetId);
        if (!target) {
          actionStatus = 'clarify';
          narrative = `There is no "${parsed.rawTarget || 'item'}" here to pick up.`;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'COLLECT_MISS',
              payload: { moveCount: nextMove },
              resultStatus: 'clarify',
            })
          );
          break;
        }
        if (!target.collectible) {
          actionStatus = 'denied';
          narrative = `You cannot carry the ${target.name} with you, though you can inspect it closely.`;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'COLLECT_DENIED',
              payload: { moveCount: nextMove, objectId: target.id },
              resultStatus: 'denied',
            })
          );
          break;
        }

        const already = initialState.inventory.some((i) => i.itemId === target.itemId);
        if (already) {
          narrative = `You already have the ${target.name} in your inventory.`;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'COLLECT_DUPLICATE',
              payload: { moveCount: nextMove, itemId: target.itemId },
              resultStatus: 'noop',
            })
          );
          break;
        }

        db.prepare(
          `INSERT INTO player_inventory (session_id, item_id, name, description, status, acquired_at_move)
           VALUES (?, ?, ?, ?, 'available', ?)`
        ).run(sessionId, target.itemId, target.name, target.itemDescription || target.inspectText, nextMove);

        storyFlags.lastTargetId = target.id;
        narrative = `Collected: ${target.name}. It has been added to your inventory.`;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'ITEM_COLLECTED',
            payload: { moveCount: nextMove, itemId: target.itemId, objectId: target.id },
          })
        );
        break;
      }

      case 'USE_ITEM': {
        const item = initialState.inventory.find((i) => i.itemId === parsed.itemId);
        if (!item) {
          actionStatus = 'denied';
          narrative = 'You do not have that item in your inventory.';
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'USE_ITEM_DENIED',
              payload: { moveCount: nextMove },
              resultStatus: 'denied',
            })
          );
          break;
        }
        narrative = `You ready the ${item.name}. ${
          (currentRoom.puzzle.requiredItems || []).includes(item.itemId)
            ? 'It fits this chamber’s mechanism! Now submit your answer to complete the puzzle.'
            : 'Keep it safe—it may help in another chamber.'
        }`;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'ITEM_USED',
            payload: { moveCount: nextMove, itemId: item.itemId, roomId: currentRoom.id },
          })
        );
        break;
      }

      case 'MOVE': {
        const currentIdx = topic.rooms.findIndex((r) => r.id === currentRoom.id);
        let targetRoom = null;
        if (parsed.roomNumber) {
          targetRoom = topic.rooms[parsed.roomNumber - 1] || null;
        } else if (parsed.direction === 'back') {
          targetRoom = topic.rooms[currentIdx - 1] || null;
        } else {
          targetRoom = topic.rooms[currentIdx + 1] || null;
        }

        if (!targetRoom) {
          actionStatus = 'denied';
          narrative = 'There is no chamber in that direction.';
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'TRANSITION_DENIED',
              payload: { moveCount: nextMove, reason: 'no_such_room' },
              resultStatus: 'denied',
            })
          );
          break;
        }

        if (!unlockedSet.has(targetRoom.id)) {
          actionStatus = 'denied';
          narrative = `${targetRoom.title} is still locked. Solve the active puzzle in ${currentRoom.title} first.`;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'TRANSITION_DENIED',
              payload: { moveCount: nextMove, targetRoomId: targetRoom.id, reason: 'locked' },
              resultStatus: 'denied',
            })
          );
          break;
        }

        nextRoomId = targetRoom.id;
        visitedSet.add(targetRoom.id);
        narrative = `You move into ${targetRoom.title}.\n\n${targetRoom.entryNarrative}\n\nObjective: ${targetRoom.objective}`;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'ROOM_ENTERED',
            payload: { moveCount: nextMove, fromRoomId: currentRoom.id, toRoomId: targetRoom.id },
          })
        );
        forceSnapshot = true;
        break;
      }

      case 'REQUEST_HINT': {
        if (!activePuzzleState || activePuzzleState.status === 'solved') {
          narrative = 'This chamber’s puzzle is already solved! You can move to another unlocked chamber.';
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'HINT_SKIPPED',
              payload: { moveCount: nextMove },
              resultStatus: 'noop',
            })
          );
          break;
        }

        const nextHintLevel = Math.min(4, activePuzzleState.hintLevel + 1);
        const hintText = currentRoom.puzzle.hintStages[nextHintLevel - 1] || currentRoom.puzzle.hintStages[0];

        db.prepare(`UPDATE puzzle_states SET hint_level = ? WHERE session_id = ? AND puzzle_id = ?`).run(
          nextHintLevel,
          sessionId,
          currentRoom.puzzle.puzzleId
        );

        narrative = `Hint (Level ${nextHintLevel}/4): ${hintText}`;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'HINT_REQUESTED',
            payload: { moveCount: nextMove, puzzleId: currentRoom.puzzle.puzzleId, hintLevel: nextHintLevel },
          })
        );
        break;
      }

      case 'ASK_EDUCATIONAL_QUESTION': {
        const edu = findEducationalAnswer({ question: input, topic, state: initialState });
        if (edu.concept) {
          db.prepare(
            `INSERT INTO educational_memory (session_id, concept_id, objective_id, status, misconception_note, updated_at)
             VALUES (?, ?, ?, 'introduced', NULL, ?)
             ON CONFLICT(session_id, concept_id) DO NOTHING`
          ).run(sessionId, edu.concept.id, edu.concept.objectiveId, ts);
        }
        narrative = llmEduPolish || edu.text;
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'EDUCATIONAL_QUESTION',
            payload: { moveCount: nextMove, conceptId: edu.concept?.id || null },
          })
        );
        break;
      }

      case 'ANSWER_PUZZLE': {
        if (!activePuzzleState || activePuzzleState.status === 'solved') {
          narrative = `The puzzle in ${currentRoom.title} is already solved. Type "go next" to continue.`;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'PUZZLE_ALREADY_SOLVED',
              payload: { moveCount: nextMove, puzzleId: currentRoom.puzzle.puzzleId },
              resultStatus: 'noop',
            })
          );
          break;
        }

        const evalResult = evaluatePuzzleAnswer({
          puzzle: currentRoom.puzzle,
          rawInput: parsed.answerText,
          inventory: initialState.inventory,
        });

        db.prepare(
          `INSERT INTO puzzle_attempts (session_id, puzzle_id, move_number, raw_input, classification, feedback, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          sessionId,
          currentRoom.puzzle.puzzleId,
          nextMove,
          input,
          evalResult.classification,
          evalResult.feedback,
          ts
        );

        const nextQState = evalResult.classification === 'partial' ? 'PARTIALLY_CORRECT' : 'INCORRECT';
        db.prepare(
          `UPDATE puzzle_states SET attempts_count = attempts_count + 1, question_state = ? WHERE session_id = ? AND puzzle_id = ?`
        ).run(nextQState, sessionId, currentRoom.puzzle.puzzleId);

        if (!evalResult.passed) {
          actionStatus = evalResult.classification;
          narrative = evalResult.feedback;
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'PUZZLE_ATTEMPT_FAILED',
              payload: {
                moveCount: nextMove,
                puzzleId: currentRoom.puzzle.puzzleId,
                classification: evalResult.classification,
              },
              resultStatus: evalResult.classification,
            })
          );
          break;
        }

        // Puzzle passed! Commit completion, concept mastery, and room unlock atomically.
        const solvedIndep = activePuzzleState.hintLevel === 0 ? 1 : 0;
        db.prepare(
          `UPDATE puzzle_states SET status = 'solved', question_state = 'COMPLETED', solved_independently = ?, solved_at_move = ? WHERE session_id = ? AND puzzle_id = ?`
        ).run(solvedIndep, nextMove, sessionId, currentRoom.puzzle.puzzleId);

        completedSet.add(currentRoom.id);

        for (const conceptId of currentRoom.puzzle.conceptIds || []) {
          const objId = currentRoom.puzzle.learningObjectiveIds?.[0] || 'obj';
          db.prepare(
            `INSERT INTO educational_memory (session_id, concept_id, objective_id, status, misconception_note, updated_at)
             VALUES (?, ?, ?, 'mastered', NULL, ?)
             ON CONFLICT(session_id, concept_id) DO UPDATE SET status = 'mastered', updated_at = excluded.updated_at`
          ).run(sessionId, conceptId, objId, ts);
        }

        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'PUZZLE_SOLVED',
            payload: { moveCount: nextMove, puzzleId: currentRoom.puzzle.puzzleId, independent: Boolean(solvedIndep) },
          })
        );
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'ROOM_COMPLETED',
            payload: { moveCount: nextMove, roomId: currentRoom.id },
          })
        );

        const currentIdx = topic.rooms.findIndex((r) => r.id === currentRoom.id);
        const nextRoom = topic.rooms[currentIdx + 1] || null;

        if (nextRoom) {
          unlockedSet.add(nextRoom.id);
          visitedSet.add(nextRoom.id);
          nextRoomId = nextRoom.id;

          db.prepare(
            `UPDATE puzzle_states SET status = 'active', question_state = 'AWAITING_ANSWER' WHERE session_id = ? AND puzzle_id = ? AND status = 'locked'`
          ).run(sessionId, nextRoom.puzzle.puzzleId);

          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'ROOM_UNLOCKED',
              payload: { moveCount: nextMove, roomId: nextRoom.id },
            })
          );
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'ROOM_ENTERED',
              payload: { moveCount: nextMove, fromRoomId: currentRoom.id, toRoomId: nextRoom.id },
            })
          );

          narrative = `${evalResult.feedback}\n\nExplanation: ${currentRoom.puzzle.explanation}\n\n— Entering ${nextRoom.title} —\n${nextRoom.entryNarrative}`;
        } else {
          sessionStatus = 'completed';
          events.push(
            appendGameEvent(db, {
              sessionId,
              stateVersion: nextVer,
              eventType: 'ADVENTURE_COMPLETED',
              payload: { moveCount: nextMove, topicId: topic.id },
            })
          );
          narrative = `${evalResult.feedback}\n\nExplanation: ${currentRoom.puzzle.explanation}\n\nCongratulations! You have completed all five chambers of ${topic.title}. View your Learning Assessment Report!`;
        }
        forceSnapshot = true;
        break;
      }

      default: {
        actionStatus = 'clarify';
        narrative = 'I did not quite understand that command. Type "help" to see available actions or inspect an object.';
        events.push(
          appendGameEvent(db, {
            sessionId,
            stateVersion: nextVer,
            eventType: 'UNKNOWN_COMMAND',
            payload: { moveCount: nextMove },
            resultStatus: 'clarify',
          })
        );
      }
    }

    // Persist updated session & session_state
    db.prepare(
      `UPDATE sessions SET status = ?, current_room_id = ?, state_version = ?, move_count = ?, updated_at = ? WHERE id = ?`
    ).run(sessionStatus, nextRoomId, nextVer, nextMove, ts, sessionId);

    db.prepare(
      `UPDATE session_state
       SET unlocked_rooms_json = ?, completed_rooms_json = ?, visited_rooms_json = ?, inspected_objects_json = ?, story_flags_json = ?, updated_at = ?
       WHERE session_id = ?`
    ).run(
      JSON.stringify([...unlockedSet]),
      JSON.stringify([...completedSet]),
      JSON.stringify([...visitedSet]),
      JSON.stringify([...inspectedSet]),
      JSON.stringify(storyFlags),
      ts,
      sessionId
    );

    db.prepare(
      `INSERT INTO narrative_memory (session_id, move_number, room_id, role, intent, content, created_at)
       VALUES (?, ?, ?, 'player', ?, ?, ?)`
    ).run(sessionId, nextMove, currentRoom.id, parsed.intent, input, ts);

    db.prepare(
      `INSERT INTO narrative_memory (session_id, move_number, room_id, role, intent, content, created_at)
       VALUES (?, ?, ?, 'narrator', ?, ?, ?)`
    ).run(sessionId, nextMove, nextRoomId, parsed.intent, narrative, ts);

    const lastEvent = events[events.length - 1];
    if (lastEvent) {
      maybeSaveSnapshot(db, sessionId, lastEvent.sequence, forceSnapshot);
    }

    const updated = loadAuthoritativeState(db, sessionId);
    return {
      intent: parsed.intent,
      status: actionStatus,
      animation: resolveMoveAnimation(parsed.intent, actionStatus),
      narrative,
      state: toPublicState(updated, topic),
      events,
    };
  });

  // Post-commit dynamic CAIMEX narration (never mutates state, never receives secret answers)
  const shouldEnhanceWithAi =
    !result.error &&
    result.status !== 'blocked' &&
    ['LOOK', 'INSPECT', 'REQUEST_HINT', 'ASK_EDUCATIONAL_QUESTION', 'ANSWER_PUZZLE'].includes(result.intent) &&
    !(result.intent === 'ANSWER_PUZZLE' && result.status === 'ok');

  if (shouldEnhanceWithAi) {
    const dynamicText = await generateDynamicChamberReply({
      mode: `${result.intent}:${result.status}`,
      playerInput: input,
      roomTitle: result.state.currentRoom.title,
      puzzlePrompt: result.state.currentRoom.puzzle.prompt,
      baseReply: result.narrative,
      discoveredClues: result.state.discoveredClues,
      recentTurns: result.state.recentNarrative,
    });

    if (dynamicText && !containsActivePuzzleAnswer(dynamicText, currentRoom.puzzle, result.state.currentRoom.puzzle.status)) {
      result.narrative = dynamicText;
      const lastNarrator = db
        .prepare(
          `SELECT id FROM narrative_memory WHERE session_id = ? AND role = 'narrator' ORDER BY id DESC LIMIT 1`
        )
        .get(sessionId);
      if (lastNarrator) {
        db.prepare(`UPDATE narrative_memory SET content = ? WHERE id = ?`).run(dynamicText, lastNarrator.id);
      }
      result.state = toPublicState(loadAuthoritativeState(db, sessionId), topic);
    }
  }

  if (idempotencyKey) {
    saveIdempotentResponse(db, sessionId, idempotencyKey, result);
  }
  return result;
}

function containsActivePuzzleAnswer(text, puzzle, puzzleStatus) {
  if (!text || puzzleStatus === 'solved' || !puzzle?.solutionSpecification) return false;
  const lower = text.toLowerCase();
  const spec = puzzle.solutionSpecification;
  if (spec.mode === 'any_concept') {
    return (spec.acceptedPhrases || []).some((p) => {
      const norm = p.toLowerCase().trim();
      return norm.length >= 3 && lower.includes(norm);
    });
  }
  if (spec.mode === 'all_groups') {
    return (spec.groups || []).some((g) =>
      (g.phrases || []).some((p) => {
        const norm = p.toLowerCase().trim();
        return norm.length >= 3 && lower.includes(norm);
      })
    );
  }
  return false;
}

function resolveMoveAnimation(intent, status) {
  if (status === 'blocked' || status === 'denied') return 'knight_brace_chunky.gif';
  if (intent === 'ANSWER_PUZZLE') {
    if (status === 'ok') return 'knight_jump_chunky.gif';
    if (status === 'partial' || status === 'incorrect') return 'knight_hurt_chunky.gif';
    return 'knight_attack_chunky.gif';
  }
  if (intent === 'MOVE') return 'knight_run_chunky.gif';
  if (intent === 'INSPECT' || intent === 'COLLECT') return 'knight_walk_chunky.gif';
  if (intent === 'USE_ITEM') return 'knight_attack_chunky.gif';
  if (intent === 'REQUEST_HINT') return 'knight_brace_chunky.gif';
  return 'knight_idle_chunky.gif';
}
