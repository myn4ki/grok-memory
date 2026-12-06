import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ask, extractNotes, gatherPassages, searchMemory, stablePrefix } from '../src/ask.js';
import { addNote, deleteMemory, ingest, listMemories, loadMemory } from '../src/memory.js';
import { buildNodes, renderMap } from '../src/tree.js';
import { outlineDocument } from '../src/chunk.js';
import { BOOK, fakeGrok, tempDir } from './helpers.js';

function setup() {
  const root = tempDir();
  const src = join(root, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'garden.md'), BOOK);
  return { root, file: join(src, 'garden.md') };
}

test('ingest builds and saves a summarised tree with entities', async () => {
  const { root, file } = setup();
  const grok = fakeGrok();
  const { mem, reused } = await ingest(file, { root, grok });
  assert.equal(mem.meta.name, 'garden');
  assert.equal(mem.meta.kind, 'book');
  assert.equal(reused, 0);
  assert.ok(mem.nodes.every((n) => typeof n.summary === 'string' && n.summary));
  assert.equal(mem.nodes[0].summary, 'Overview of the whole source.');
  assert.equal(mem.entities[0].name, 'Alice');
  assert.ok(grok.calls.every((c) => c.cacheKey === 'grok-memory:garden'));

  const loaded = loadMemory('garden', root);
  assert.equal(loaded.nodes.length, mem.nodes.length);
  assert.equal(listMemories(root)[0].name, 'garden');
  assert.equal(loaded.meta.usage.calls, grok.usage.calls);
});

test('re-ingesting unchanged content reuses every summary', async () => {
  const { root, file } = setup();
  await ingest(file, { root, grok: fakeGrok() });
  const grok2 = fakeGrok();
  const { reused, mem } = await ingest(file, { root, grok: grok2 });
  assert.equal(reused, mem.nodes.length);
  assert.equal(grok2.calls.length, 0);
});

test('editing one chapter only re-summarises the changed path', async () => {
  const { root, file } = setup();
  const first = await ingest(file, { root, grok: fakeGrok() });
  writeFileSync(file, BOOK.replace('mechanical roses', 'mechanical tulips'));
  const grok2 = fakeGrok();
  const { reused, mem } = await ingest(file, { root, grok: grok2 });
  assert.ok(reused >= mem.nodes.length - 4, `expected most nodes reused, got ${reused}/${mem.nodes.length}`);
  assert.ok(grok2.calls.length <= 4);
  assert.equal(first.mem.nodes.length, mem.nodes.length);
});

test('dry run estimates without calling the API', async () => {
  const { root, file } = setup();
  const r = await ingest(file, { root, dryRun: true });
  assert.ok(r.estimate.leaves >= 4);
  assert.ok(r.estimate.inputTokens > r.estimate.sourceTokens);
  assert.deepEqual(listMemories(root), []);
});

test('ask navigates, gathers cited passages and keeps a cache-friendly prefix', async () => {
  const { root, file } = setup();
  await ingest(file, { root, grok: fakeGrok() });
  const mem = loadMemory('garden', root);
  const lampLeaf = mem.leaves.find((n) => /northern mines/.test(n.text));
  const grok = fakeGrok({ select: () => [lampLeaf.id] });

  const res = await ask(mem, 'Where will Alice find a new crystal?', { grok });
  assert.equal(res.answer, 'The answer [P1].');
  const lampSource = res.sources.find((s) => s.id === lampLeaf.id);
  assert.ok(lampSource, 'navigated passage must be included');
  assert.match(lampSource.title, /Chapter 3/);
  assert.doesNotMatch(lampSource.title, /Chapter 3: The Lamp › Chapter 3: The Lamp/);
  assert.match(lampSource.locator, /garden\.md:\d+-\d+/);
  assert.deepEqual(res.sources.map((s) => s.label), res.sources.map((_, i) => `P${i + 1}`));

  const [nav, answer] = grok.calls;
  assert.deepEqual(nav.messages.slice(0, 3), answer.messages.slice(0, 3), 'stable prefix must be identical');
  assert.match(answer.messages.at(-1).content, /northern mines/);
  assert.match(nav.messages[1].content, /Key entities/);
});

test('notes become part of the memory prefix', async () => {
  const { root, file } = setup();
  await ingest(file, { root, grok: fakeGrok() });
  const mem = loadMemory('garden', root);
  addNote(mem, 'Rook is secretly the grandfather.');
  const again = loadMemory('garden', root);
  assert.match(stablePrefix(again)[1].content, /Rook is secretly the grandfather/);
  const notes = await extractNotes(again, [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }], { grok: fakeGrok() });
  assert.deepEqual(notes, ['Alice is brave.']);
});

test('gatherPassages respects the token budget and document order', async () => {
  const { root, file } = setup();
  await ingest(file, { root, grok: fakeGrok() });
  const mem = loadMemory('garden', root);
  const all = gatherPassages(mem, [mem.nodes[0].id], [], 100000);
  assert.equal(all.length, mem.leaves.length);
  const order = all.map((id) => mem.nodes.findIndex((n) => n.id === id));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(gatherPassages(mem, [mem.nodes[0].id], [], 1).length, 0);
});

test('searchMemory works offline', async () => {
  const { root, file } = setup();
  await ingest(file, { root, grok: fakeGrok() });
  const r = searchMemory(loadMemory('garden', root), 'tin gardener Rook');
  assert.match(r[0].text, /tin gardener named Rook/);
});

test('code repositories respect .gitignore and skip binaries', async () => {
  const root = tempDir();
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'node_modules', 'x'), { recursive: true });
  mkdirSync(join(repo, 'secret'), { recursive: true });
  writeFileSync(join(repo, '.gitignore'), 'secret/\n*.log\n');
  writeFileSync(join(repo, 'src', 'pay.js'), 'export function charge(card) {\n  return gateway.charge(card);\n}\n');
  writeFileSync(join(repo, 'src', 'util.js'), 'export const add = (a, b) => a + b;\n');
  writeFileSync(join(repo, 'node_modules', 'x', 'index.js'), 'ignored');
  writeFileSync(join(repo, 'secret', 'keys.js'), 'ignored');
  writeFileSync(join(repo, 'debug.log'), 'ignored');
  writeFileSync(join(repo, '.env'), 'API_KEY=secret');
  writeFileSync(join(repo, 'server.pem'), '-----BEGIN PRIVATE KEY-----');
  writeFileSync(join(repo, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));

  const { mem } = await ingest(repo, { root, grok: fakeGrok() });
  assert.equal(mem.meta.kind, 'code');
  const files = [...new Set(mem.leaves.map((n) => n.file))].sort();
  assert.deepEqual(files, ['src/pay.js', 'src/util.js']);
  assert.match(renderMap(mem.nodes), /\[n\d+\] src\//);
  deleteMemory(mem.meta.name, root);
  assert.deepEqual(listMemories(root), []);
});

test('renderMap falls back to fewer levels when the budget is small', () => {
  const nodes = buildNodes(outlineDocument(BOOK, { title: 'Book' }));
  nodes.forEach((n) => (n.summary = 'word '.repeat(40)));
  const big = renderMap(nodes, { maxTokens: 20000 });
  const small = renderMap(nodes, { maxTokens: 150 });
  assert.ok(small.length < big.length);
  assert.match(small, /\[n1\]/);
});
