// Test helpers: a fake Grok client that answers deterministically and records calls.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function fakeGrok({ select = (ids) => ids.slice(0, 2), answer = 'The answer [P1].' } = {}) {
  const calls = [];
  const usage = { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
  return {
    model: 'grok-test',
    usage,
    calls,
    async call(req) {
      calls.push(req);
      usage.calls++;
      usage.inputTokens += 100;
      usage.cachedTokens += 60;
      usage.outputTokens += 10;
      const prompt = req.prompt ?? req.messages.at(-1).content;
      if (req.schema?.name === 'summaries') {
        const ids = [...prompt.matchAll(/<item id="(n\d+)">/g)].map((m) => m[1]);
        return { summaries: ids.map((id) => ({ id, summary: `summary of ${id}` })) };
      }
      if (req.schema?.name === 'entities') {
        return { entities: [{ name: 'Alice', type: 'character', description: 'The protagonist.', node_ids: ['n1'] }] };
      }
      if (req.schema?.name === 'selection') {
        const ids = [...prompt.matchAll(/\[(n\d+)\]/g)].map((m) => m[1]);
        return { node_ids: select([...new Set(ids)], prompt) };
      }
      if (req.schema?.name === 'notes') return { notes: ['Alice is brave.'] };
      if (/overview/i.test(prompt)) return 'Overview of the whole source.';
      return answer;
    },
  };
}

export const tempDir = () => mkdtempSync(join(tmpdir(), 'grok-memory-test-'));

export const BOOK = `# The Clockwork Garden

A short novel used for tests.

## Chapter 1: The Gate

Alice found a brass gate behind the old library. The gate was locked with a gear-shaped keyhole.
She remembered her grandfather's pocket watch.

## Chapter 2: The Key

The pocket watch opened the gate. Inside, mechanical roses turned toward a cold blue lamp.
A tin gardener named Rook greeted her.

## Chapter 3: The Lamp

Rook explained that the lamp powered every flower. If it failed, the garden would stop forever.
Alice promised to find a new crystal for the lamp in the northern mines.
`;
