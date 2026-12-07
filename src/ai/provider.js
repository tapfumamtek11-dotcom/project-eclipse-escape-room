import { config } from '../config.js';

// Configurable AI provider abstraction (supports CAIMEX / OpenAI-compatible endpoints)
// with guaranteed deterministic fallback when offline or unconfigured.

export function getAiMode() {
  if (config.ai.apiUrl && config.ai.apiKey) {
    return 'live-llm';
  }
  return 'deterministic-local';
}

export async function callLlmJson({ systemPrompt, userPrompt }) {
  if (!config.ai.apiUrl || !config.ai.apiKey) {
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
        temperature: 0.2,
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
    return typeof content === 'string' ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
