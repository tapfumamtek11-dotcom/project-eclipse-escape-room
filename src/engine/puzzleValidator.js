// Deterministic puzzle answer evaluation with fair minor-typo tolerance.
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

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function matchesPhrase(cleaned, rawPhrase) {
  const normPhrase = normalizeText(rawPhrase);
  if (!normPhrase) return false;
  if (cleaned === normPhrase) return true;

  const escaped = normPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(^|\\s)${escaped}(\\s|$)`, 'i');
  if (regex.test(cleaned)) return true;

  // Allow minor spelling mistakes for alphabetic phrases (never for pure numbers)
  const isNumeric = /^\d+(\.\d+)?$/.test(normPhrase);
  if (!isNumeric && normPhrase.length >= 5) {
    const maxDist = normPhrase.length >= 9 ? 2 : 1;
    if (Math.abs(cleaned.length - normPhrase.length) <= maxDist && levenshtein(cleaned, normPhrase) <= maxDist) {
      return true;
    }
  }
  return false;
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
    const matched = spec.acceptedPhrases.some((phrase) => matchesPhrase(cleaned, phrase));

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
      const hit = group.phrases.some((phrase) => matchesPhrase(cleaned, phrase));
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
