import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkText, detectHeading, outlineDocument, rebalance } from '../src/chunk.js';
import { BOOK } from './helpers.js';

test('chunkText respects the size limit and keeps line numbers', () => {
  const text = Array.from({ length: 300 }, (_, i) => (i % 10 === 9 ? '' : `line ${i + 1} ${'x'.repeat(30)}`)).join('\n');
  const chunks = chunkText(text, { maxTokens: 200 });
  assert.ok(chunks.length > 5);
  for (const c of chunks) assert.ok(c.text.length <= 200 * 4 + 50, `chunk too large: ${c.text.length}`);
  assert.equal(chunks[0].lineStart, 1);
  for (let i = 1; i < chunks.length; i++) assert.ok(chunks[i].lineStart > chunks[i - 1].lineEnd - 1);
  assert.match(chunks[1].text, new RegExp(`^line ${chunks[1].lineStart} `));
});

test('chunkText hard-wraps giant single lines', () => {
  const chunks = chunkText('a'.repeat(10000), { maxTokens: 500 });
  assert.ok(chunks.length >= 5);
  assert.ok(chunks.every((c) => c.text.length <= 2000));
  assert.equal(chunks.map((c) => c.text).join(''), 'a'.repeat(10000));
});

test('detectHeading recognises Markdown and chapter lines but not prose', () => {
  assert.deepEqual(detectHeading('## Chapter 2: The Key'), { level: 2, title: 'Chapter 2: The Key' });
  assert.equal(detectHeading('CHƯƠNG IV: Trở về')?.level, 2);
  assert.equal(detectHeading('Hồi 3')?.level, 2);
  assert.equal(detectHeading('Part II')?.level, 1);
  assert.equal(detectHeading('Prologue')?.level, 2);
  assert.equal(detectHeading('Part of the plan was simple.'), null);
  assert.equal(detectHeading('Phần mềm này rất tốt'), null);
  assert.equal(detectHeading('Chapter and verse'), null);
});

test('outlineDocument builds a heading tree with an opening section', () => {
  const root = outlineDocument(BOOK, { title: 'Book', file: 'book.md' });
  const top = root.children[0];
  assert.equal(top.title, 'The Clockwork Garden');
  assert.deepEqual(
    top.children.map((c) => c.title),
    ['The Clockwork Garden (lines 1-4)', 'Chapter 1: The Gate', 'Chapter 2: The Key', 'Chapter 3: The Lamp'],
  );
  const ch2 = top.children[2].children[0];
  assert.match(ch2.text, /pocket watch opened the gate/);
  assert.equal(ch2.file, 'book.md');
});

test('rebalance groups oversized child lists', () => {
  const node = { title: 'Root', children: Array.from({ length: 45 }, (_, i) => ({ title: `c${i}`, text: 'x' })) };
  rebalance(node, 20);
  assert.equal(node.children.length, 3);
  assert.equal(node.children[0].children.length, 20);
  assert.match(node.children[0].title, /part 1 \(c0 … c19\)/);
});
