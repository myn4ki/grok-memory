import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHandler } from '../src/mcp.js';
import { ingest, loadMemory } from '../src/memory.js';
import { BOOK, fakeGrok, tempDir } from './helpers.js';

async function setup() {
  const root = tempDir();
  const file = join(root, 'garden.md');
  writeFileSync(file, BOOK);
  await ingest(file, { root, grok: fakeGrok() });
  return { root, handle: createHandler({ root, grokFactory: () => fakeGrok() }) };
}

const call = (handle, name, args, id = 1) => handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('initialize and tools/list', async () => {
  const { handle } = await setup();
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['memory_list', 'memory_map', 'memory_search', 'memory_ask', 'memory_remember']);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('memory tools work end to end', async () => {
  const { root, handle } = await setup();
  assert.match((await call(handle, 'memory_list', {})).result.content[0].text, /garden \(book\)/);
  assert.match((await call(handle, 'memory_map', { name: 'garden' })).result.content[0].text, /Key entities/);
  assert.match((await call(handle, 'memory_search', { name: 'garden', query: 'pocket watch' })).result.content[0].text, /pocket watch/);
  const asked = await call(handle, 'memory_ask', { name: 'garden', question: 'What opened the gate?' });
  assert.match(asked.result.content[0].text, /The answer \[P1\]/);
  assert.match(asked.result.content[0].text, /Sources:/);
  await call(handle, 'memory_remember', { name: 'garden', note: 'Sequel planned.' });
  assert.equal(loadMemory('garden', root).notes[0].text, 'Sequel planned.');
});

test('errors are reported as tool errors', async () => {
  const { handle } = await setup();
  const missing = await call(handle, 'memory_map', { name: 'nope' });
  assert.equal(missing.result.isError, true);
  assert.match(missing.result.content[0].text, /No memory named "nope"/);
  const noArg = await call(handle, 'memory_ask', { name: 'garden' });
  assert.equal(noArg.result.isError, true);
  const unknown = await call(handle, 'nope', {});
  assert.equal(unknown.error.code, -32602);
});
