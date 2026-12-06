// Answering questions from a memory: navigate the tree, gather passages, answer with citations.
import { renderEntities } from './memory.js';
import { breadcrumb, isLeaf, leavesUnder, locator } from './tree.js';
import { estimateTokens, truncate } from './util.js';

const SYSTEM = [
  'You are Grok with a long-term memory of a large source (a book, document collection or code repository).',
  'The memory is given as a map: an overview, an outline of sections with ids like [n12], a sheet of key entities, and notes.',
  'When asked to select, pick the node ids whose full text is needed. When given passages, answer from them.',
  'Rules for answers:',
  '- Ground every claim in the passages, the map, the entities or the notes. Cite passages inline like [P2].',
  '- If the memory does not contain the answer, say so plainly and suggest where it might be.',
  '- Quote short exact phrases when precision matters (names, numbers, code identifiers).',
  "- Answer in the user's language.",
].join('\n');

const SELECT_SCHEMA = {
  name: 'selection',
  schema: {
    type: 'object',
    properties: { node_ids: { type: 'array', items: { type: 'string' } } },
    required: ['node_ids'],
  },
};

const NOTES_SCHEMA = {
  name: 'notes',
  schema: {
    type: 'object',
    properties: { notes: { type: 'array', items: { type: 'string' } } },
    required: ['notes'],
  },
};

/**
 * Messages that stay identical across questions, so the xAI prompt cache can reuse them.
 * Order: instructions, map, entities, notes (notes are append-only, so the prefix stays stable).
 */
export function stablePrefix(mem) {
  const entities = renderEntities(mem.entities);
  const notes = mem.notes.map((n) => `- (${n.date.slice(0, 10)}) ${n.text}`).join('\n');
  const memoryDoc = [
    `# Memory "${mem.meta.name}" (${mem.meta.kind})`,
    mem.map(),
    entities ? `## Key entities\n${entities}` : '',
    notes ? `## Notes\n${notes}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: memoryDoc },
    { role: 'assistant', content: 'Memory loaded. I will navigate it by node id and cite passages.' },
  ];
}

const cacheKeyOf = (mem) => `grok-memory:${mem.meta.name}`;

function describe(id, mem) {
  const n = mem.byId.get(id);
  const crumb = breadcrumb(id, mem.byId);
  return `[${id}] ${crumb || n.title}${locator(n) ? ` (${locator(n)})` : ''}: ${truncate((n.summary || '').replace(/\s+/g, ' '), 200)}`;
}

/** Pick leaves under the selected nodes, prioritising keyword relevance, within a token budget. */
export function gatherPassages(mem, selectedIds, hits, budgetTokens) {
  const score = new Map(hits.map((h) => [h.id, h.score]));
  const directLeaves = new Set(selectedIds.filter((id) => mem.byId.has(id) && isLeaf(mem.byId.get(id))));
  const candidates = [];
  const seen = new Set();
  for (const id of selectedIds) {
    if (!mem.byId.has(id)) continue;
    leavesUnder(id, mem.byId).forEach((leafId, order) => {
      if (seen.has(leafId)) return;
      seen.add(leafId);
      candidates.push({ id: leafId, rank: (directLeaves.has(leafId) ? 1000 : 0) + (score.get(leafId) || 0) * 10 - order * 0.01 });
    });
  }
  // Keyword hits are a safety net when navigation misses something.
  for (const h of hits.slice(0, 3)) {
    if (!seen.has(h.id)) candidates.push({ id: h.id, rank: h.score * 5 });
  }
  candidates.sort((a, b) => b.rank - a.rank);

  const picked = [];
  let used = 0;
  for (const c of candidates) {
    const t = mem.byId.get(c.id).tokens;
    if (used + t > budgetTokens) continue;
    picked.push(c.id);
    used += t;
  }
  const order = new Map(mem.nodes.map((n, i) => [n.id, i]));
  return picked.sort((a, b) => order.get(a) - order.get(b));
}

/**
 * Answer a question. `history` is an array of {role, content} from earlier turns (question/answer only).
 * Returns { answer, sources, selected }.
 */
export async function ask(mem, question, { grok, history = [], budgetTokens = 40000, onStatus = () => {} } = {}) {
  const prefix = stablePrefix(mem);
  const cacheKey = cacheKeyOf(mem);
  const hits = mem.search.search(question, 12);

  onStatus('navigating');
  const hitLines = hits.map((h) => describe(h.id, mem)).join('\n');
  let selection = await grok.call({
    messages: [
      ...prefix,
      ...history,
      {
        role: 'user',
        content:
          `Question: ${question}\n\nKeyword search hits:\n${hitLines || '(none)'}\n\n` +
          'Which node ids should be opened to answer? Prefer the most specific nodes; choose sections when the answer spans them. ' +
          'Return 1-10 ids as JSON {"node_ids": [...]}. Return an empty list only if the map and notes alone fully answer it.',
      },
    ],
    schema: SELECT_SCHEMA,
    cacheKey,
  });
  let selected = (selection.node_ids || []).filter((id) => mem.byId.has(id)).slice(0, 10);

  // Drill down once when the chosen sections are much larger than the budget.
  const size = selected.reduce((s, id) => s + mem.byId.get(id).tokens, 0);
  const groups = selected.filter((id) => !isLeaf(mem.byId.get(id)));
  if (size > budgetTokens * 1.5 && groups.length) {
    onStatus('drilling down');
    const children = groups.flatMap((g) => mem.byId.get(g).children).slice(0, 120);
    selection = await grok.call({
      messages: [
        ...prefix,
        ...history,
        {
          role: 'user',
          content:
            `Question: ${question}\n\nThe sections you chose are too large to read fully. Their parts:\n` +
            children.map((id) => describe(id, mem)).join('\n') +
            '\n\nReturn the 1-10 most relevant ids as JSON {"node_ids": [...]}.',
        },
      ],
      schema: SELECT_SCHEMA,
      cacheKey,
    });
    const refined = (selection.node_ids || []).filter((id) => mem.byId.has(id));
    if (refined.length) selected = [...refined, ...selected.filter((id) => isLeaf(mem.byId.get(id)))];
  }

  const passageIds = gatherPassages(mem, selected, hits, budgetTokens);
  const sources = passageIds.map((id, i) => {
    const n = mem.byId.get(id);
    return { label: `P${i + 1}`, id, title: breadcrumb(id, mem.byId) || n.title, locator: locator(n) };
  });
  const passages = sources
    .map((s) => `[${s.label}] ${s.title}${s.locator ? ` (${s.locator})` : ''}\n\`\`\`\n${mem.byId.get(s.id).text}\n\`\`\``)
    .join('\n\n');

  onStatus('answering');
  const answer = await grok.call({
    messages: [
      ...prefix,
      ...history,
      {
        role: 'user',
        content: `${passages ? `Passages from memory:\n\n${passages}\n\n` : 'No passages were opened.\n\n'}Question: ${question}`,
      },
    ],
    cacheKey,
    maxOutputTokens: 8000,
  });

  return { answer, sources, selected };
}

/** Ask Grok which durable facts from a conversation are worth remembering. */
export async function extractNotes(mem, history, { grok }) {
  if (!history.length) return [];
  const transcript = history.map((m) => `${m.role.toUpperCase()}: ${m.content}`).join('\n\n');
  const reply = await grok.call({
    messages: [
      ...stablePrefix(mem),
      {
        role: 'user',
        content:
          `Conversation so far:\n\n${transcript}\n\n` +
          'List up to 5 durable facts, insights or decisions from this conversation that are worth adding to the memory notes ' +
          'and are NOT already in the map, entities or notes. One sentence each. Return JSON {"notes": [...]}.',
      },
    ],
    schema: NOTES_SCHEMA,
    cacheKey: cacheKeyOf(mem),
  });
  return (reply.notes || []).filter((n) => typeof n === 'string' && n.trim()).slice(0, 5);
}

/** Keyword search without calling the API: returns passages with locators. */
export function searchMemory(mem, query, limit = 5) {
  return mem.search.search(query, limit).map((h) => {
    const n = mem.byId.get(h.id);
    return { id: h.id, score: Number(h.score.toFixed(3)), title: breadcrumb(h.id, mem.byId) || n.title, locator: locator(n), text: n.text };
  });
}

export const historyTokens = (history) => history.reduce((s, m) => s + estimateTokens(m.content), 0);
