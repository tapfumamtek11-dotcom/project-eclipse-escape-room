// Deterministic puzzle answer evaluation.
// Server-side only; never exposes solutionSpecification to clients.

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingAnswerPhrases(str) {
  return str
    .replace(/^(i think (the )?(answer|solution) is|the answer is|answer is|my answer is|is it|maybe|try|it is|its)\s+/i, '')
    .trim();
}

export function evaluatePuzzleAnswer({ puzzle, rawInput, inventory }) {
  const missingItems = (puzzle.requiredItems || []).filter(
    (reqId) => !inventory.some((item) => item.itemId === reqId && item.status === 'available')
  );

  if (missingItems.length > 0) {
    return {
      classification: 'incorrect',
      passed: false,
      missingItems,
      feedback:
        'You are missing a required item before this mechanism can be unlocked. Check earlier discoveries or rooms for collectible items.',
    };
  }

  const cleaned = stripLeadingAnswerPhrases(normalizeText(rawInput));
  if (!cleaned || cleaned.length < 1) {
    return {
      classification: 'ambiguous',
      passed: false,
      feedback: 'Please provide a clearer answer or inspect the room objects for clues.',
    };
  }

  const spec = puzzle.solutionSpecification;

  if (spec.mode === 'any_concept') {
    const matched = spec.acceptedPhrases.some((phrase) => {
      const normPhrase = normalizeText(phrase);
      if (cleaned === normPhrase) return true;
      // Word-boundary containment for multi-word or distinct terms
      const escaped = normPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'i');
      return regex.test(cleaned);
    });

    if (matched) {
      return {
        classification: 'correct',
        passed: true,
        feedback: puzzle.completionFeedback,
      };
    }

    return {
      classification: 'incorrect',
      passed: false,
      feedback:
        'Not quite right. Review your discovered clues in the Clue Journal, or type "hint" for progressive guidance.',
    };
  }

  if (spec.mode === 'all_groups') {
    const matchedGroups = [];
    const missingGroups = [];

    for (const group of spec.groups) {
      const hit = group.phrases.some((phrase) => {
        const normPhrase = normalizeText(phrase);
        const escaped = normPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'i');
        return regex.test(cleaned);
      });
      if (hit) {
        matchedGroups.push(group.label);
      } else {
        missingGroups.push(group.label);
      }
    }

    if (missingGroups.length === 0) {
      return {
        classification: 'correct',
        passed: true,
        feedback: puzzle.completionFeedback,
      };
    }

    if (matchedGroups.length > 0) {
      return {
        classification: 'partial',
        passed: false,
        feedback: `You got part of it (${matchedGroups.join(', ')}), but you still need to include the remaining part (${missingGroups.join(', ')}).`,
      };
    }

    return {
      classification: 'incorrect',
      passed: false,
      feedback:
        'That does not match the final seal requirements. Inspect both evidence sources in this room and include both parts in your answer.',
    };
  }

  return {
    classification: 'incorrect',
    passed: false,
    feedback: 'Unable to validate answer.',
  };
}
