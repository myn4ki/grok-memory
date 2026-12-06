// Memory storage and ingestion: source → outline → summarised tree → entities → saved to disk.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { Bm25 } from './search.js';
import { loadSource } from './sources.js';
import { buildNodes, indexNodes, isLeaf, renderMap, summarizeTree } from './tree.js';
import { estimateTokens, slugify, writeJson } from './util.js';

export const FORMAT_VERSION = 1;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const memoryRoot = (dir) => resolve(dir || process.env.GROK_MEMORY_DIR || join(homedir(), '.grok-memory'));

export function memoryDir(name, root) {
  if (!NAME_RE.test(name)) throw new Error(`Invalid memory name "${name}". Use lowercase letters, digits, ".", "_" or "-".`);
  return join(memoryRoot(root), name);
}

export const defaultName = (path) => slugify(basename(resolve(path), extname(path)));

export function listMemories(root) {
  const dir = memoryRoot(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'meta.json')))
    .map((e) => JSON.parse(readFileSync(join(dir, e.name, 'meta.json'), 'utf8')))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function deleteMemory(name, root) {
  const dir = memoryDir(name, root);
  if (!existsSync(join(dir, 'meta.json'))) throw new Error(`No memory named "${name}"`);
  rmSync(dir, { recursive: true, force: true });
}

/** Load a memory from disk with lazily-built indexes. */
export function loadMemory(name, root) {
  const dir = memoryDir(name, root);
  if (!existsSync(join(dir, 'meta.json'))) {
    throw new Error(`No memory named "${name}". Create one with: grok-memory ingest <path> --name ${name}`);
  }
  const read = (f, fallback) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), 'utf8')) : fallback);
  const mem = {
    dir,
    meta: read('meta.json'),
    nodes: read('nodes.json', []),
    entities: read('entities.json', []),
    notes: read('notes.json', []),
  };
  return hydrate(mem);
}

/** Attach derived, non-persisted helpers to a memory object. */
export function hydrate(mem) {
  mem.byId = indexNodes(mem.nodes);
  mem.leaves = mem.nodes.filter(isLeaf);
  let bm25 = null;
  Object.defineProperty(mem, 'search', {
    get: () => (bm25 ??= new Bm25(mem.leaves.map((n) => ({ id: n.id, text: `${n.title}\n${n.text}` })))),
  });
  mem.map = () => renderMap(mem.nodes);
  return mem;
}

export function saveMemory(mem) {
  writeJson(join(mem.dir, 'meta.json'), mem.meta);
  writeJson(join(mem.dir, 'nodes.json'), mem.nodes);
  writeJson(join(mem.dir, 'entities.json'), mem.entities);
  writeJson(join(mem.dir, 'notes.json'), mem.notes);
}

export function addNote(mem, text, source = 'user') {
  const note = { date: new Date().toISOString(), source, text: text.trim() };
  mem.notes.push(note);
  writeJson(join(mem.dir, 'notes.json'), mem.notes);
  return note;
}

/** Rough cost preview before spending tokens. */
export function estimate(nodes) {
  const leaves = nodes.filter(isLeaf);
  const groups = nodes.filter((n) => !isLeaf(n) && n.children.length > 1);
  const sourceTokens = leaves.reduce((s, n) => s + n.tokens, 0);
  const inputTokens = Math.round(sourceTokens * 1.1 + groups.length * 1500 + 5000);
  const outputTokens = Math.round((leaves.length + groups.length) * 130 + 3000);
  return {
    leaves: leaves.length,
    sections: groups.length,
    sourceTokens,
    inputTokens,
    outputTokens,
    calls: Math.ceil(sourceTokens / 40000) + Math.ceil(groups.length / 10) + 2,
  };
}

const ENTITY_SCHEMA = {
  name: 'entities',
  schema: {
    type: 'object',
    properties: {
      entities: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            type: { type: 'string' },
            description: { type: 'string' },
            node_ids: { type: 'array', items: { type: 'string' } },
          },
          required: ['name', 'type', 'description', 'node_ids'],
        },
      },
    },
    required: ['entities'],
  },
};

/** Extract a sheet of key entities (characters, places, modules, APIs...) from section summaries. */
export async function extractEntities(nodes, { grok, kind, cacheKey, maxTokens = 80000 }) {
  const lines = [];
  let used = 0;
  // Section summaries first (broad coverage), then leaf summaries while budget remains.
  const ordered = [...nodes.filter((n) => !isLeaf(n)), ...nodes.filter(isLeaf)];
  for (const n of ordered) {
    const line = `[${n.id}] ${n.title}: ${n.summary || ''}`;
    used += estimateTokens(line);
    if (used > maxTokens) break;
    lines.push(line);
  }
  const types =
    kind === 'code'
      ? 'module, service, component, data-model, api, config, external-dependency, decision'
      : 'character, place, organization, object, event, concept, term';
  const reply = await grok.call({
    system:
      'You are Grok, building a reference sheet for a long-term memory. Extract the most important recurring entities. ' +
      'Descriptions must be factual (1-2 sentences), in the same language as the source, and only use the given summaries.',
    prompt:
      `Extract up to 60 key entities of these types: ${types}.\n` +
      'For each, list the node ids (from the brackets) where it matters most (max 5).\n\n' +
      lines.join('\n'),
    schema: ENTITY_SCHEMA,
    cacheKey,
  });
  return (reply.entities || []).slice(0, 60);
}

export function renderEntities(entities) {
  if (!entities.length) return '';
  return entities.map((e) => `- **${e.name}** (${e.type}): ${e.description}${e.node_ids?.length ? ` [${e.node_ids.join(', ')}]` : ''}`).join('\n');
}

/**
 * Ingest (or re-ingest) a source. Summaries of unchanged parts are reused from the previous version.
 * Returns { mem, estimate, reused, usage }.
 */
export async function ingest(path, { name, root, grok, dryRun = false, chunkTokens, concurrency = 4, onProgress = () => {} } = {}) {
  const absPath = resolve(path);
  const memName = name || defaultName(absPath);
  const dir = memoryDir(memName, root);
  const source = loadSource(absPath, { maxTokens: chunkTokens });
  const nodes = buildNodes(source.root);
  const est = estimate(nodes);
  if (dryRun) return { name: memName, estimate: est, kind: source.kind, stats: source.stats };

  const previous = existsSync(join(dir, 'meta.json')) ? loadMemory(memName, root) : null;
  const cache = new Map((previous?.nodes || []).filter((n) => n.summary).map((n) => [n.hash, n.summary]));
  const reused = nodes.filter((n) => cache.has(n.hash)).length;
  const cacheKey = `grok-memory:${memName}`;

  await summarizeTree(nodes, { grok, kind: source.kind, cache, concurrency, onProgress, cacheKey });

  const rootChanged = !previous || previous.nodes[0]?.hash !== nodes[0].hash;
  onProgress({ stage: 'entities' });
  const entities = rootChanged || !previous.entities.length ? await extractEntities(nodes, { grok, kind: source.kind, cacheKey }) : previous.entities;

  const now = new Date().toISOString();
  const mem = hydrate({
    dir,
    meta: {
      formatVersion: FORMAT_VERSION,
      name: memName,
      title: source.title,
      kind: source.kind,
      source: absPath,
      model: grok.model,
      createdAt: previous?.meta.createdAt || now,
      updatedAt: now,
      stats: { ...source.stats, leaves: est.leaves, sections: est.sections, sourceTokens: est.sourceTokens },
      usage: addUsage(previous?.meta.usage, grok.usage),
    },
    nodes,
    entities,
    notes: previous?.notes || [],
  });
  saveMemory(mem);
  return { mem, estimate: est, reused, usage: { ...grok.usage } };
}

export function addUsage(a = {}, b = {}) {
  const keys = ['calls', 'inputTokens', 'cachedTokens', 'outputTokens'];
  return Object.fromEntries(keys.map((k) => [k, (a[k] || 0) + (b[k] || 0)]));
}

/** Persist the usage of a session (ask/chat) into meta.json. */
export function recordUsage(mem, usage) {
  mem.meta.usage = addUsage(mem.meta.usage, usage);
  writeJson(join(mem.dir, 'meta.json'), mem.meta);
}
