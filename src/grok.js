// Dependency-free client for the xAI Responses API with retries, structured output,
// prompt-cache routing and usage accounting.
// Docs: https://docs.x.ai/developers/rest-api-reference/inference/responses

export const DEFAULT_BASE_URL = 'https://api.x.ai/v1';
export const DEFAULT_MODEL = 'grok-4.7';
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

/** Collect every `output_text` part from `message` items (skipping `reasoning` items). */
export function extractText(data) {
  if (!data || !Array.isArray(data.output)) return '';
  return data.output
    .filter((item) => item && item.type === 'message' && Array.isArray(item.content))
    .flatMap((item) => item.content)
    .filter((part) => part && part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

/** Parse a JSON object from model text, tolerating code fences or surrounding prose. */
export function parseJson(text) {
  const s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(s);
  } catch {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start === -1 || end <= start) throw new Error('Model reply did not contain JSON');
    return JSON.parse(s.slice(start, end + 1));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Create a Grok client. All calls share usage totals, which is handy for cost reporting.
 */
export function createGrok({
  apiKey = process.env.XAI_API_KEY,
  model = process.env.GROK_MODEL || DEFAULT_MODEL,
  baseUrl = process.env.XAI_BASE_URL || DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  retries = 4,
} = {}) {
  const usage = { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };

  async function call({ messages, prompt, system, schema, cacheKey, temperature = 0.2, maxOutputTokens = 16000 }) {
    if (!apiKey) {
      throw new Error('Missing XAI_API_KEY. Create a key in the xAI console (https://console.x.ai) and export it.');
    }
    const input = messages ? [...messages] : [];
    if (!messages) {
      if (system) input.push({ role: 'system', content: system });
      input.push({ role: 'user', content: prompt });
    }
    const body = { model, input, temperature, max_output_tokens: maxOutputTokens, store: false };
    if (cacheKey) body.prompt_cache_key = cacheKey;
    if (schema) body.text = { format: { type: 'json_schema', name: schema.name, schema: schema.schema, strict: true } };

    for (let attempt = 0; ; attempt++) {
      let res;
      let raw = '';
      try {
        res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/responses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
        });
        raw = await res.text();
      } catch (err) {
        if (attempt < retries) {
          await sleepImpl(backoff(attempt));
          continue;
        }
        throw new Error(`Network error calling xAI API: ${err.message}`);
      }

      let data = null;
      try {
        data = JSON.parse(raw);
      } catch {
        // handled below
      }

      if (!res.ok) {
        if (RETRYABLE.has(res.status) && attempt < retries) {
          await sleepImpl(backoff(attempt));
          continue;
        }
        const err = data && data.error;
        const detail = typeof err === 'string' ? err : err?.message || raw.slice(0, 500);
        throw new Error(`xAI API error (${res.status}): ${detail}`);
      }
      if (data && data.error) {
        throw new Error(`xAI API error: ${data.error.message || JSON.stringify(data.error)}`);
      }

      const u = data?.usage || {};
      usage.calls += 1;
      usage.inputTokens += u.input_tokens || 0;
      usage.cachedTokens += u.input_tokens_details?.cached_tokens || 0;
      usage.outputTokens += u.output_tokens || 0;

      const text = extractText(data).trim();
      if (!text) throw new Error('xAI API returned no text output.');
      return schema ? parseJson(text) : text;
    }
  }

  return { call, usage, model };
}

function backoff(attempt) {
  return Math.min(30000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 250);
}
