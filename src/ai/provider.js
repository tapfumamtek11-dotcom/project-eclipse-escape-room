import { config } from '../config.js';

// Configurable AI provider abstraction (CAIMEX / OpenAI-compatible)
// with guaranteed deterministic fallback when offline or unconfigured.

export function getAiMode() {
  if (config.ai.apiUrl && config.ai.apiKey) {
    return `caimex-live (${config.ai.model})`;
  }
  return 'deterministic-local';
}

export async function callLlmJson({ systemPrompt, userPrompt }) {
  if (!config.ai.apiUrl || !config.ai.apiKey || process.env.DISABLE_LIVE_AI === '1') {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ai.timeoutMs);

  try {
    const res = await fetch(config.ai.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.ai.apiKey}`,
      },
      body: JSON.stringify({
        model: config.ai.model,
        temperature: 0.45,
        max_tokens: 220,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' && content.trim() ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function generateDynamicChamberReply({
  mode,
  playerInput,
  roomTitle,
  puzzlePrompt,
  baseReply,
  discoveredClues = [],
  recentTurns = [],
}) {
  const clueSummary =
    discoveredClues.length > 0
      ? discoveredClues.map((c) => `- ${c.title}: ${c.text}`).join('\n')
      : 'None discovered yet.';

  const historySummary =
    recentTurns.length > 0
      ? recentTurns
          .slice(-4)
          .map((t) => `${t.role}: ${t.content.slice(0, 140)}`)
          .join('\n')
      : 'Session just started.';

  const systemPrompt =
    'You are the Game Master of Project Eclipse, an educational escape room. ' +
    'CRITICAL COMPETITION RULES:\n' +
    '1. NEVER reveal the puzzle answer, first letter, or solution words.\n' +
    '2. NEVER invent historical or scientific facts beyond the provided Base Fact / Clues.\n' +
    '3. Keep your reply concise (2-4 sentences), atmospheric, and conversational—not robotic.\n' +
    '4. End with a brief Socratic question or helpful observation nudge that guides the learner without giving the answer away.';

  const userPrompt =
    `Action Mode: ${mode}\n` +
    `Chamber: ${roomTitle}\n` +
    `Active Challenge: ${puzzlePrompt}\n` +
    `Player Said: "${playerInput}"\n` +
    `Authoritative Base Result (must remain true): ${baseReply}\n` +
    `Discovered Clues:\n${clueSummary}\n` +
    `Recent Turns:\n${historySummary}\n\n` +
    'Rewrite/enhance the Authoritative Base Result into an engaging, helpful Game Master response with a Socratic follow-up question.';

  return callLlmJson({ systemPrompt, userPrompt });
}
