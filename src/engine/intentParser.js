// Deterministic natural-language command parser.
// Recognizes: LOOK, INSPECT, COLLECT, USE_ITEM, MOVE, ANSWER_PUZZLE,
// REQUEST_HINT, ASK_EDUCATIONAL_QUESTION, RECALL_CLUE, CHECK_INVENTORY,
// CHECK_OBJECTIVE, HELP, UNKNOWN.

function normalize(s) {
  return String(s || '').trim().toLowerCase();
}

function findMatchingObject(text, objects, lastTargetId) {
  if (/\b(it|that|this|the object)\b/i.test(text) && lastTargetId) {
    const found = objects.find((o) => o.id === lastTargetId);
    if (found) return found;
  }
  for (const obj of objects) {
    const candidates = [obj.id, obj.name, obj.shortLabel].filter(Boolean);
    for (const c of candidates) {
      const words = c.toLowerCase().split(/[\s-]+/).filter((w) => w.length > 2);
      if (text.includes(c.toLowerCase())) return obj;
      if (words.some((w) => text.includes(w))) return obj;
    }
  }
  return null;
}

function findMatchingItem(text, inventory) {
  for (const item of inventory) {
    const words = item.name.toLowerCase().split(/[\s-]+/).filter((w) => w.length > 2);
    if (text.includes(item.name.toLowerCase()) || text.includes(item.itemId.toLowerCase())) {
      return item;
    }
    if (words.some((w) => text.includes(w))) return item;
  }
  return null;
}

export function parseIntentDeterministic({ input, room, inventory, storyFlags }) {
  const raw = String(input || '').trim();
  const text = normalize(raw);
  const lastTargetId = storyFlags?.lastTargetId || null;

  if (!text) {
    return { intent: 'UNKNOWN', confidence: 0 };
  }

  // 1. Help
  if (/^(help|commands|controls|\?)$/i.test(text)) {
    return { intent: 'HELP', confidence: 1 };
  }

  // 2. Inventory
  if (/^(inventory|bag|items|my items|check inventory|what am i carrying)$/i.test(text)) {
    return { intent: 'CHECK_INVENTORY', confidence: 1 };
  }

  // 3. Objective
  if (/^(objective|goal|status|what should i do|what do i do)$/i.test(text)) {
    return { intent: 'CHECK_OBJECTIVE', confidence: 1 };
  }

  // 4. Recall clues
  if (/(what did .* say|recall|my clues|show clues|clue journal|journal|clues)/i.test(text) && !/hint/i.test(text)) {
    return { intent: 'RECALL_CLUE', query: raw, confidence: 0.9 };
  }

  // 5. Request hint
  if (/^(hint|give me a hint|need a hint|clue please|i am stuck|i'm stuck|stuck)$/i.test(text) || /\b(give|need|want)\b.*\bhint\b/i.test(text)) {
    return { intent: 'REQUEST_HINT', confidence: 0.95 };
  }

  // 6. Look around
  if (/^(look|look around|observe|where am i|describe room|survey)$/i.test(text)) {
    return { intent: 'LOOK', confidence: 0.95 };
  }

  // 7. Collect item
  if (/^(pick up|pickup|take|collect|grab|get)\b/i.test(text)) {
    const obj = findMatchingObject(text, room.objects, lastTargetId);
    return {
      intent: 'COLLECT',
      targetId: obj ? obj.id : null,
      rawTarget: raw.replace(/^(pick up|pickup|take|collect|grab|get)\s+/i, '').trim(),
      confidence: obj ? 0.95 : 0.6,
    };
  }

  // 8. Use item
  if (/^(use|place|insert|apply)\b/i.test(text)) {
    const item = findMatchingItem(text, inventory);
    const obj = findMatchingObject(text, room.objects, lastTargetId);
    return {
      intent: 'USE_ITEM',
      itemId: item ? item.itemId : null,
      targetId: obj ? obj.id : null,
      confidence: item ? 0.9 : 0.6,
    };
  }

  // 9. Inspect / read object
  if (/^(inspect|examine|read|check|study|look at|open)\b/i.test(text)) {
    const obj = findMatchingObject(text, room.objects, lastTargetId);
    return {
      intent: 'INSPECT',
      targetId: obj ? obj.id : null,
      rawTarget: raw.replace(/^(inspect|examine|read|check|study|look at|open)\s+/i, '').trim(),
      confidence: obj ? 0.95 : 0.65,
    };
  }

  // 10. Move between rooms
  if (/^(go|move|enter|walk|travel|proceed|advance|back|previous|next)\b/i.test(text)) {
    let direction = 'next';
    if (/\b(back|previous|prev|return)\b/i.test(text)) {
      direction = 'back';
    }
    const roomNumMatch = text.match(/\broom\s*(\d+)\b/i);
    return {
      intent: 'MOVE',
      direction,
      roomNumber: roomNumMatch ? Number(roomNumMatch[1]) : null,
      confidence: 0.9,
    };
  }

  // 11. Educational question (do not mistake for puzzle answer)
  if (/^(explain|what is|what are|why did|why does|how did|how does|tell me about|who built|when was)\b/i.test(text) || text.endsWith('?')) {
    return {
      intent: 'ASK_EDUCATIONAL_QUESTION',
      question: raw,
      confidence: 0.85,
    };
  }

  // 12. Explicit or implicit puzzle answer
  return {
    intent: 'ANSWER_PUZZLE',
    answerText: raw,
    confidence: 0.8,
  };
}
