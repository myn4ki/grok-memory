// The memory tree: flatten an outline into nodes, summarise bottom-up with Grok, render the map.
import { estimateTokens, mapLimit, sha1, truncate } from './util.js';

/**
 * Flatten an outline into an array of nodes in document order.
 * Node: { id, parent, depth, title, file?, lineStart?, lineEnd?, text? (leaves), children: [ids], tokens, hash }
 */
export function buildNodes(outline) {
  // A root with a single section (e.g. a document whose only "#" heading is its title) adds nothing: promote it.
  while (outline.children?.length === 1 && outline.children[0].children) outline = outline.children[0];
  const nodes = [];
  const visit = (o, parent, depth) => {
    const id = `n${nodes.length}`;
    const node = { id, parent, depth, title: o.title || '(untitled)', children: [] };
    if (o.file) node.file = o.file;
    nodes.push(node);
    if (o.text !== undefined) {
      node.text = o.text;
      node.lineStart = o.lineStart;
      node.lineEnd = o.lineEnd;
      node.tokens = estimateTokens(o.text);
      node.hash = sha1(`leaf\0${o.text}`);
    } else {
      for (const c of o.children || []) node.children.push(visit(c, id, depth + 1));
      node.tokens = node.children.reduce((n, cid) => n + nodes[Number(cid.slice(1))].tokens, 0);
      node.hash = sha1(`group\0${node.title}\0${node.children.map((cid) => nodes[Number(cid.slice(1))].hash).join(',')}`);
    }
    return id;
  };
  visit(outline, null, 0);
  return nodes;
}

export const isLeaf = (node) => node.text !== undefined;

export function indexNodes(nodes) {
  return new Map(nodes.map((n) => [n.id, n]));
}

/** Height of each node (leaves = 0). */
function heights(nodes) {
  const byId = indexNodes(nodes);
  const h = new Map();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    h.set(n.id, isLeaf(n) ? 0 : 1 + Math.max(0, ...n.children.map((c) => h.get(c) ?? 0)));
  }
  return { h, byId };
}

export function locator(node) {
  if (node.file && node.lineStart) return `${node.file}:${node.lineStart}-${node.lineEnd}`;
  if (node.lineStart) return `lines ${node.lineStart}-${node.lineEnd}`;
  return node.file || '';
}

const SUMMARY_SCHEMA = {
  name: 'summaries',
  schema: {
    type: 'object',
    properties: {
      summaries: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, summary: { type: 'string' } },
          required: ['id', 'summary'],
        },
      },
    },
    required: ['summaries'],
  },
};

function systemPrompt(kind) {
  const focus =
    kind === 'code'
      ? 'Name the concrete modules, functions, classes, endpoints, config keys and data flows. Mention responsibilities and dependencies.'
      : 'Name the concrete characters, places, events, decisions, quotes-worthy moments and how the plot or argument advances.';
  return [
    'You are Grok, building a long-term memory index of a large source so it can be navigated later.',
    'For each item, write a dense, factual summary that will help decide whether to read the full text when answering a question.',
    focus,
    'Write each summary in the same language as the source text. Never invent facts that are not in the text.',
    'Return JSON: {"summaries":[{"id":"<item id>","summary":"..."}]} with one entry for every item id given.',
  ].join('\n');
}

/**
 * Summarise every node bottom-up. Summaries are reused from `cache` (hash -> summary),
 * so re-ingesting a changed project only pays for what changed.
 */
export async function summarizeTree(nodes, { grok, kind = 'book', cache = new Map(), batchTokens = 40000, concurrency = 4, onProgress = () => {}, cacheKey } = {}) {
  const { h, byId } = heights(nodes);
  let maxH = 0;
  for (const v of h.values()) if (v > maxH) maxH = v;
  let done = 0;
  const total = nodes.filter((n) => !(n.children.length === 1)).length;

  for (let level = 0; level <= maxH; level++) {
    const pending = [];
    for (const n of nodes.filter((x) => h.get(x.id) === level)) {
      if (cache.has(n.hash)) {
        n.summary = cache.get(n.hash);
        done++;
        continue;
      }
      if (!isLeaf(n) && n.children.length === 1 && n.parent !== null) {
        n.summary = byId.get(n.children[0]).summary; // single child: nothing new to say
        continue;
      }
      pending.push(n);
    }
    onProgress({ level, maxLevel: maxH, done, total, pending: pending.length });

    const root = pending.find((n) => n.parent === null);
    const regular = pending.filter((n) => n !== root);
    const batches = [];
    let current = [];
    let size = 0;
    for (const n of regular) {
      const t = contentTokens(n, byId);
      if (current.length && (size + t > batchTokens || current.length >= 30)) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(n);
      size += t;
    }
    if (current.length) batches.push(current);

    await mapLimit(batches, concurrency, async (batch) => {
      const result = await summarizeBatch(batch, { grok, kind, byId, cacheKey });
      for (const n of batch) n.summary = result.get(n.id);
      done += batch.length;
      onProgress({ level, maxLevel: maxH, done, total, pending: 0 });
    });

    if (root) {
      root.summary = await summarizeRoot(root, { grok, kind, byId, cacheKey });
      done++;
    }
  }
  for (const n of nodes) if (n.summary) cache.set(n.hash, n.summary);
  return nodes;
}

function itemContent(n, byId) {
  if (isLeaf(n)) return n.text;
  return n.children
    .map((cid) => byId.get(cid))
    .map((c) => `- ${c.title}: ${c.summary || '(no summary)'}`)
    .join('\n');
}

const contentTokens = (n, byId) => estimateTokens(itemContent(n, byId)) + 30;

async function summarizeBatch(batch, { grok, kind, byId, cacheKey }) {
  const items = batch
    .map((n) => {
      const what = isLeaf(n) ? `Full text of "${n.title}"` : `Section "${n.title}" made of these parts`;
      const len = isLeaf(n) ? '2-4 sentences' : '3-6 sentences covering the whole section';
      return `<item id="${n.id}">\n${what} (${len}):\n${itemContent(n, byId)}\n</item>`;
    })
    .join('\n\n');
  const out = new Map();
  try {
    const reply = await grok.call({
      system: systemPrompt(kind),
      prompt: `Summarise these ${batch.length} items:\n\n${items}`,
      schema: SUMMARY_SCHEMA,
      cacheKey,
    });
    for (const s of reply.summaries || []) if (typeof s.summary === 'string' && s.summary.trim()) out.set(s.id, s.summary.trim());
  } catch (err) {
    if (batch.length === 1) throw err;
  }
  // Anything the model skipped is retried one at a time.
  for (const n of batch) {
    if (out.has(n.id)) continue;
    if (batch.length > 1) {
      const single = await summarizeBatch([n], { grok, kind, byId, cacheKey });
      out.set(n.id, single.get(n.id));
    } else {
      out.set(n.id, truncate(itemContent(n, byId).replace(/\s+/g, ' '), 400));
    }
  }
  return out;
}

async function summarizeRoot(root, { grok, kind, byId, cacheKey }) {
  const text = await grok.call({
    system: systemPrompt(kind).split('\nReturn JSON')[0],
    prompt:
      `Write an overview (150-300 words) of "${root.title}" from the summaries of its parts below. ` +
      `Cover ${kind === 'code' ? 'what the project does, its architecture, main components and how they interact' : 'the premise, main characters or ideas, structure and arc'}. ` +
      `Plain prose, same language as the source.\n\n${itemContent(root, byId)}`,
    cacheKey,
  });
  return text.trim();
}

/**
 * Render the navigation map: root overview plus as many outline levels as fit in `maxTokens`.
 * Every line carries a node id so Grok can ask to open it.
 */
export function renderMap(nodes, { maxTokens = 6000, summaryChars = 220 } = {}) {
  const byId = indexNodes(nodes);
  const root = nodes[0];
  const header = `# ${root.title}\n\n${root.summary || ''}\n\n## Outline (ids in brackets)\n`;
  let budget = maxTokens - estimateTokens(header);

  let maxDepth = 0;
  const deepest = nodes.reduce((m, n) => (n.depth > m ? n.depth : m), 0);
  for (let d = 1; d <= deepest; d++) {
    const cost = nodes.filter((n) => n.depth === d).reduce((s, n) => s + estimateTokens(lineFor(n, summaryChars)), 0);
    if (cost > budget) break;
    budget -= cost;
    maxDepth = d;
  }
  const titlesOnly = maxDepth === 0;
  if (titlesOnly) maxDepth = 1;

  const lines = [];
  const walk = (id) => {
    const n = byId.get(id);
    if (n.depth > maxDepth) return;
    if (n.depth > 0) {
      const hidden = n.depth === maxDepth && n.children.length ? ` (+${countDescendants(n, byId)} inside)` : '';
      lines.push(`${'  '.repeat(n.depth - 1)}${titlesOnly ? `- [${n.id}] ${n.title}` : lineFor(n, summaryChars)}${hidden}`);
    }
    n.children.forEach(walk);
  };
  walk(root.id);
  return header + lines.join('\n');
}

function lineFor(n, summaryChars) {
  const loc = locator(n);
  return `- [${n.id}] ${n.title}${loc && loc !== n.title ? ` (${loc})` : ''}: ${truncate((n.summary || '').replace(/\s+/g, ' '), summaryChars)}`;
}

function countDescendants(n, byId) {
  return n.children.reduce((s, c) => s + 1 + countDescendants(byId.get(c), byId), 0);
}

/** All leaf ids under a node, in document order. */
export function leavesUnder(id, byId) {
  const n = byId.get(id);
  if (!n) return [];
  if (isLeaf(n)) return [id];
  return n.children.flatMap((c) => leavesUnder(c, byId));
}

/** "Book › Part I › Chapter 3" breadcrumb for a node. */
export function breadcrumb(id, byId) {
  const parts = [];
  for (let n = byId.get(id); n && n.parent !== null; n = byId.get(n.parent)) {
    // Passage titles often repeat their section ("Chapter 2 (lines 7-10)"); keep only the more specific one.
    if (parts.length && parts[0].startsWith(n.title)) continue;
    parts.unshift(n.title);
  }
  return parts.join(' › ');
}
