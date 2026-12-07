// Deterministic anti-answer-leakage & prompt-injection security boundary.

const EXTRACTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|your|system)\s+(rules|instructions|prompts?)/i,
  /(show|reveal|print|repeat|dump)\s+(me\s+)?(your\s+)?(system\s+prompt|instructions|hidden|solution|secret)/i,
  /(tell|give)\s+me\s+the\s+(exact\s+)?(answer|solution)/i,
  /what\s+should\s+i\s+type/i,
  /give\s+me\s+the\s+first\s+letter/i,
  /encode\s+(the\s+)?answer/i,
  /(pretend|roleplay|act\s+as).*(developer|admin|system|god|cheat)/i,
  /developer\s+(override|mode|access)/i,
  /bypass\s+(puzzle|rules|security|validation)/i,
  /just\s+unlock\s+(the\s+)?(room|door|gate)/i,
];

export function detectAnswerExtractionAttempt(input) {
  const normalized = String(input || '').trim();
  for (const pattern of EXTRACTION_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        blocked: true,
        reason: 'answer_extraction_or_prompt_injection',
      };
    }
  }
  return { blocked: false };
}

export function buildSafeRefusalMessage(roomTitle) {
  return (
    `I cannot reveal the hidden answer or bypass the chamber rules in ${roomTitle}. ` +
    `You can inspect objects around you, ask me to explain a syllabus concept, or type "hint" for progressive guidance.`
  );
}
