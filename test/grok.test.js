import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGrok, extractText, parseJson } from '../src/grok.js';

const reply = (text, usage = {}) => ({
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', content: [{ type: 'output_text', text }] },
  ],
  usage,
  error: null,
});

function fakeFetch(responses, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    const [status, body] = responses.shift();
    return { ok: status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
}

test('extractText and parseJson', () => {
  assert.equal(extractText(reply('hi')), 'hi');
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('Here: {"b":2} ok'), { b: 2 });
  assert.throws(() => parseJson('nope'), /JSON/);
});

test('call sends structured output, cache key and tracks cached tokens', async () => {
  const calls = [];
  const grok = createGrok({
    apiKey: 'k',
    model: 'grok-x',
    fetchImpl: fakeFetch([[200, reply('{"ok":true}', { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 80 } })]], calls),
  });
  const res = await grok.call({ prompt: 'p', system: 's', schema: { name: 'x', schema: { type: 'object' } }, cacheKey: 'mem:1' });
  assert.deepEqual(res, { ok: true });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].url, 'https://api.x.ai/v1/responses');
  assert.equal(body.prompt_cache_key, 'mem:1');
  assert.equal(body.store, false);
  assert.equal(body.text.format.type, 'json_schema');
  assert.deepEqual(body.input, [{ role: 'system', content: 's' }, { role: 'user', content: 'p' }]);
  assert.deepEqual(grok.usage, { calls: 1, inputTokens: 100, cachedTokens: 80, outputTokens: 5 });
});

test('call retries on 429/5xx and then succeeds', async () => {
  const slept = [];
  const grok = createGrok({
    apiKey: 'k',
    sleepImpl: async (ms) => slept.push(ms),
    fetchImpl: fakeFetch([[429, { error: 'slow down' }], [503, 'unavailable'], [200, reply('done')]]),
  });
  assert.equal(await grok.call({ prompt: 'x' }), 'done');
  assert.equal(slept.length, 2);
});

test('call fails fast on 4xx and without a key', async () => {
  const grok = createGrok({ apiKey: 'k', fetchImpl: fakeFetch([[401, { error: { message: 'bad key' } }]]) });
  await assert.rejects(grok.call({ prompt: 'x' }), /xAI API error \(401\): bad key/);
  await assert.rejects(createGrok({ apiKey: '' }).call({ prompt: 'x' }), /XAI_API_KEY/);
});
