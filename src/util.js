import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const sha1 = (text) => createHash('sha1').update(text).digest('hex');

const WIDE = /[　-鿿가-힯豈-﫿]/g;

/** Rough token estimate: ~4 chars per token for Latin text, ~1 per CJK character. */
export function estimateTokens(text) {
  const s = String(text);
  const wide = (s.match(WIDE) || []).length;
  return Math.ceil((s.length - wide) / 4) + wide;
}

/** Write a file atomically (temp file + rename) so a crash never leaves half-written JSON. */
export function writeFileAtomic(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

export const writeJson = (path, value) => writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);

/** Map over items with at most `limit` promises in flight, preserving order. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export function slugify(text) {
  const s = String(text)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || 'memory';
}

export const truncate = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
