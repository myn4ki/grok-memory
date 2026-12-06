// MCP server (JSON-RPC 2.0 over stdio) exposing grok-memory to agents and IDEs.
import { createInterface } from 'node:readline';
import { ask, searchMemory } from './ask.js';
import { createGrok } from './grok.js';
import { addNote, listMemories, loadMemory, recordUsage, renderEntities } from './memory.js';

export const SERVER_INFO = { name: 'grok-memory', version: '1.0.0' };
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const str = (description) => ({ type: 'string', description });

export const TOOLS = [
  {
    name: 'memory_list',
    description: 'List the long-term memories (books, documents, code repositories) available to Grok.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_map',
    description: 'Show the overview, outline and key entities of a memory. Cheap; no model call.',
    inputSchema: { type: 'object', properties: { name: str('Memory name') }, required: ['name'] },
  },
  {
    name: 'memory_search',
    description: 'Keyword search inside a memory. Returns raw passages with file/line locators. No model call.',
    inputSchema: {
      type: 'object',
      properties: { name: str('Memory name'), query: str('Search terms'), limit: { type: 'number', description: 'Max passages (default 5)' } },
      required: ['name', 'query'],
    },
  },
  {
    name: 'memory_ask',
    description: 'Ask Grok a question about a memory. Grok navigates the memory tree and answers with cited passages.',
    inputSchema: { type: 'object', properties: { name: str('Memory name'), question: str('The question') }, required: ['name', 'question'] },
  },
  {
    name: 'memory_remember',
    description: 'Add a durable note to a memory so future answers take it into account.',
    inputSchema: { type: 'object', properties: { name: str('Memory name'), note: str('The fact or decision to remember') }, required: ['name', 'note'] },
  },
];

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

export async function callTool(name, args, { root, grokFactory = () => createGrok() } = {}) {
  switch (name) {
    case 'memory_list': {
      const list = listMemories(root);
      if (!list.length) return text('No memories yet. Create one with: grok-memory ingest <path>');
      return text(list.map((m) => `- ${m.name} (${m.kind}): ${m.title} — ${m.stats.sourceTokens} tokens, updated ${m.updatedAt.slice(0, 10)}`).join('\n'));
    }
    case 'memory_map': {
      const mem = loadMemory(args.name, root);
      const ent = renderEntities(mem.entities);
      return text(`${mem.map()}${ent ? `\n\n## Key entities\n${ent}` : ''}`);
    }
    case 'memory_search': {
      const mem = loadMemory(args.name, root);
      const results = searchMemory(mem, args.query, Math.min(20, Number(args.limit) || 5));
      if (!results.length) return text('No matches.');
      return text(results.map((r) => `### ${r.title} (${r.locator || r.id}) score ${r.score}\n\`\`\`\n${r.text}\n\`\`\``).join('\n\n'));
    }
    case 'memory_ask': {
      const mem = loadMemory(args.name, root);
      const grok = grokFactory();
      const res = await ask(mem, args.question, { grok });
      recordUsage(mem, grok.usage);
      const src = res.sources.map((s) => `[${s.label}] ${s.title}${s.locator ? ` (${s.locator})` : ''}`).join('\n');
      return text(`${res.answer}${src ? `\n\nSources:\n${src}` : ''}`);
    }
    case 'memory_remember': {
      const mem = loadMemory(args.name, root);
      addNote(mem, args.note, 'mcp');
      return text(`Noted in "${args.name}".`);
    }
    default:
      return null;
  }
}

export function createHandler(opts = {}) {
  return async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && msg.id !== undefined ? { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } } : null;
    }
    const { id, method, params = {} } = msg;
    const notification = id === undefined || id === null;
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'Long-term memory for large books and code repositories, answered by Grok. Start with memory_list.',
        });
      case 'ping':
        return notification ? null : ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
        const args = params.arguments || {};
        for (const key of tool.inputSchema.required || []) {
          if (typeof args[key] !== 'string' || !args[key].trim()) return ok(text(`Missing required argument "${key}".`, true));
        }
        try {
          return ok(await callTool(tool.name, args, opts));
        } catch (err) {
          return ok(text(err.message, true));
        }
      }
      default:
        return notification ? null : fail(-32601, `Method not found: ${method}`);
    }
  };
}

export function startMcpServer(opts = {}) {
  const handle = createHandler(opts);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (raw) => {
    const line = raw.replace(/^﻿/, '');
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const res = await handle(m);
      if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  });
  process.stderr.write('[grok-memory] MCP server ready\n');
}
