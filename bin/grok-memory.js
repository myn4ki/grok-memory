#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { ask, extractNotes, historyTokens, searchMemory } from '../src/ask.js';
import { createGrok, DEFAULT_MODEL } from '../src/grok.js';
import { startMcpServer } from '../src/mcp.js';
import {
  addNote,
  defaultName,
  deleteMemory,
  ingest,
  listMemories,
  loadMemory,
  memoryRoot,
  recordUsage,
  renderEntities,
} from '../src/memory.js';

const HELP = `grok-memory: long-term memory for Grok. Ingest a book or a whole codebase once, then ask anything with cited answers.

Usage:
  grok-memory ingest <path> [--name <name>] [--estimate]   Build a memory from .md/.txt/.epub, a code file or a directory
  grok-memory update <name>                                Re-ingest the source; only changed parts are re-summarised
  grok-memory ask <name> "<question>"                      One-shot question with cited sources
  grok-memory chat <name>                                  Interactive conversation (/remember, /sources, /map, /exit)
  grok-memory search <name> "<terms>"                      Keyword search, no API call
  grok-memory map <name>                                   Show the overview and outline
  grok-memory entities <name>                              Show the key entities sheet
  grok-memory remember <name> "<note>"                     Add a durable note
  grok-memory notes <name>                                 List notes
  grok-memory list                                         List memories
  grok-memory stats <name>                                 Size and token usage (including cached tokens)
  grok-memory delete <name> --yes                          Delete a memory
  grok-memory mcp                                          Run as an MCP server on stdio

Options:
  --name <name>          Memory name (default: derived from the path)
  --estimate             Show size and estimated cost without calling the API
  --budget <tokens>      Max tokens of source passages per answer (default: 40000)
  --chunk-tokens <n>     Target chunk size when ingesting (default: 1200)
  --concurrency <n>      Parallel requests when ingesting (default: 4)
  --limit <n>            Results for search (default: 5)
  --json                 Machine-readable output for ask/search/list
  --dir <path>           Memory store (default: $GROK_MEMORY_DIR or ~/.grok-memory)
  -m, --model <id>       Grok model (default: $GROK_MODEL or ${DEFAULT_MODEL})
  -v, --version          Print version
  -h, --help             Show this help

Environment:
  XAI_API_KEY            Your xAI API key (required for ingest/update/ask/chat)
`;

const VALUE_FLAGS = new Set(['--name', '--budget', '--chunk-tokens', '--concurrency', '--limit', '--dir', '--model', '-m']);

export function parseCli(argv) {
  const flags = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      if (argv[i + 1] === undefined) throw new Error(`Missing value for ${a}`);
      flags[a.replace(/^-+/, '')] = argv[++i];
    } else if (a.startsWith('-') && a !== '-') {
      flags[a.replace(/^-+/, '')] = true;
    } else args.push(a);
  }
  if (flags.m) flags.model = flags.m;
  return { command: args[0], args: args.slice(1), flags };
}

const out = (s = '') => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const fmt = (n) => Number(n || 0).toLocaleString('en-US');

const PRICE_IN = num(process.env.GROK_PRICE_INPUT, 2.0); // USD per 1M input tokens
const PRICE_OUT = num(process.env.GROK_PRICE_OUTPUT, 6.0); // USD per 1M output tokens

function need(value, what) {
  if (!value) throw new Error(`Missing ${what}. Run grok-memory --help`);
  return value;
}

function printSources(sources) {
  if (!sources.length) return;
  err('\nSources:');
  for (const s of sources) err(`  [${s.label}] ${s.title}${s.locator ? `  (${s.locator})` : ''}`);
}

function progress(p) {
  if (p.stage === 'entities') return err('  extracting key entities...');
  if (p.pending) err(`  level ${p.level}/${p.maxLevel}: summarising ${p.pending} item(s)...`);
}

async function main() {
  const { command, args, flags } = parseCli(process.argv.slice(2));
  if (flags.version || flags.v) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return out(pkg.version);
  }
  if (!command || command === 'help' || flags.help || flags.h) return process.stdout.write(HELP);

  const root = flags.dir;
  const needsApi = ['ingest', 'update', 'ask', 'chat'].includes(command) && !flags.estimate;
  if (needsApi && !process.env.XAI_API_KEY) {
    throw new Error('XAI_API_KEY is not set. Create a key at https://console.x.ai, then: export XAI_API_KEY="xai-..."');
  }
  const grok = () => createGrok(flags.model ? { model: flags.model } : {});

  switch (command) {
    case 'ingest':
    case 'update': {
      let path = args[0];
      let name = flags.name;
      if (command === 'update') {
        name = need(args[0], 'memory name');
        path = loadMemory(name, root).meta.source;
      }
      need(path, 'path to ingest');
      name ||= defaultName(path);

      if (flags.estimate) {
        const r = await ingest(path, { name, root, dryRun: true, chunkTokens: num(flags['chunk-tokens'], undefined) });
        const usd = (r.estimate.inputTokens * PRICE_IN + r.estimate.outputTokens * PRICE_OUT) / 1e6;
        out(`Memory "${r.name}" (${r.kind}) — ${r.stats.files} file(s), ${r.estimate.leaves} passages, ${r.estimate.sections} sections`);
        out(`Source size:   ~${fmt(r.estimate.sourceTokens)} tokens`);
        out(`Ingest cost:   ~${fmt(r.estimate.inputTokens)} input + ~${fmt(r.estimate.outputTokens)} output tokens in ~${r.estimate.calls} calls`);
        out(`               ≈ $${usd.toFixed(2)} at $${PRICE_IN}/M in, $${PRICE_OUT}/M out (set GROK_PRICE_INPUT/OUTPUT to adjust)`);
        out('This is a one-time cost; later updates only pay for what changed.');
        return;
      }

      const g = grok();
      err(`${command === 'update' ? 'Updating' : 'Ingesting'} ${path} as "${name}" with ${g.model}...`);
      const t0 = Date.now();
      const r = await ingest(path, { name, root, grok: g, chunkTokens: num(flags['chunk-tokens'], undefined), concurrency: num(flags.concurrency, 4), onProgress: progress });
      out(`✓ Memory "${r.mem.meta.name}" ready: ${r.estimate.leaves} passages, ${r.estimate.sections} sections, ${r.mem.entities.length} entities`);
      if (r.reused) out(`  reused ${r.reused} unchanged summaries`);
      out(`  ${fmt(r.usage.calls)} calls, ${fmt(r.usage.inputTokens)} input (${fmt(r.usage.cachedTokens)} cached), ${fmt(r.usage.outputTokens)} output tokens, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      out(`  Try: grok-memory ask ${r.mem.meta.name} "What is this about?"`);
      return;
    }

    case 'ask': {
      const mem = loadMemory(need(args[0], 'memory name'), root);
      const question = need(args.slice(1).join(' '), 'question');
      const g = grok();
      const res = await ask(mem, question, { grok: g, budgetTokens: num(flags.budget, 40000), onStatus: (s) => !flags.json && err(`… ${s}`) });
      recordUsage(mem, g.usage);
      if (flags.json) return out(JSON.stringify({ answer: res.answer, sources: res.sources, usage: g.usage }, null, 2));
      out(`\n${res.answer}`);
      printSources(res.sources);
      err(`\n${fmt(g.usage.inputTokens)} input tokens (${fmt(g.usage.cachedTokens)} cached), ${fmt(g.usage.outputTokens)} output`);
      return;
    }

    case 'chat': {
      const mem = loadMemory(need(args[0], 'memory name'), root);
      const g = grok();
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const history = [];
      let lastSources = [];
      out(`💬 Chatting with memory "${mem.meta.name}": ${mem.meta.title}`);
      out('   Commands: /remember [note], /sources, /map, /exit\n');
      try {
        for (;;) {
          const q = (await rl.question('you › ')).trim();
          if (!q) continue;
          if (q === '/exit' || q === '/quit') break;
          if (q === '/sources') {
            printSources(lastSources);
            continue;
          }
          if (q === '/map') {
            out(mem.map());
            continue;
          }
          if (q.startsWith('/remember')) {
            const note = q.slice('/remember'.length).trim();
            const notes = note ? [note] : await extractNotes(mem, history, { grok: g });
            for (const n of notes) {
              addNote(mem, n, note ? 'user' : 'chat');
              out(`  📝 ${n}`);
            }
            if (!notes.length) out('  Nothing new to remember.');
            continue;
          }
          const res = await ask(mem, q, { grok: g, history, budgetTokens: num(flags.budget, 40000), onStatus: (s) => err(`  … ${s}`) });
          out(`\ngrok › ${res.answer}\n`);
          lastSources = res.sources;
          history.push({ role: 'user', content: q }, { role: 'assistant', content: res.answer });
          while (historyTokens(history) > 30000 && history.length > 2) history.splice(0, 2);
        }
      } finally {
        rl.close();
        recordUsage(mem, g.usage);
        err(`Session: ${fmt(g.usage.calls)} calls, ${fmt(g.usage.inputTokens)} input (${fmt(g.usage.cachedTokens)} cached), ${fmt(g.usage.outputTokens)} output tokens`);
      }
      return;
    }

    case 'search': {
      const mem = loadMemory(need(args[0], 'memory name'), root);
      const results = searchMemory(mem, need(args.slice(1).join(' '), 'search terms'), num(flags.limit, 5));
      if (flags.json) return out(JSON.stringify(results, null, 2));
      if (!results.length) return out('No matches.');
      for (const r of results) out(`\n── ${r.title} ${r.locator ? `(${r.locator}) ` : ''}score ${r.score}\n${r.text.trim().split('\n').slice(0, 12).join('\n')}`);
      return;
    }

    case 'map':
      return out(loadMemory(need(args[0], 'memory name'), root).map());

    case 'entities': {
      const mem = loadMemory(need(args[0], 'memory name'), root);
      return out(renderEntities(mem.entities) || 'No entities.');
    }

    case 'remember': {
      const mem = loadMemory(need(args[0], 'memory name'), root);
      addNote(mem, need(args.slice(1).join(' '), 'note'));
      return out(`📝 Noted in "${mem.meta.name}".`);
    }

    case 'notes': {
      const mem = loadMemory(need(args[0], 'memory name'), root);
      if (!mem.notes.length) return out('No notes yet.');
      for (const n of mem.notes) out(`- ${n.date.slice(0, 10)} [${n.source}] ${n.text}`);
      return;
    }

    case 'list': {
      const list = listMemories(root);
      if (flags.json) return out(JSON.stringify(list, null, 2));
      if (!list.length) return out(`No memories in ${memoryRoot(root)}. Create one with: grok-memory ingest <path>`);
      for (const m of list) out(`${m.name.padEnd(24)} ${m.kind.padEnd(5)} ${fmt(m.stats.sourceTokens).padStart(10)} tokens  ${m.updatedAt.slice(0, 10)}  ${m.title}`);
      return;
    }

    case 'stats': {
      const { meta, entities, notes } = loadMemory(need(args[0], 'memory name'), root);
      const u = meta.usage || {};
      out(`${meta.name}: ${meta.title} (${meta.kind})`);
      out(`  source:    ${meta.source}`);
      out(`  size:      ${fmt(meta.stats.sourceTokens)} tokens, ${meta.stats.leaves} passages, ${meta.stats.sections} sections, ${meta.stats.files} file(s)`);
      out(`  memory:    ${entities.length} entities, ${notes.length} notes`);
      out(`  usage:     ${fmt(u.calls)} calls, ${fmt(u.inputTokens)} input tokens (${fmt(u.cachedTokens)} cached, ${u.inputTokens ? Math.round((100 * u.cachedTokens) / u.inputTokens) : 0}%), ${fmt(u.outputTokens)} output`);
      out(`  updated:   ${meta.updatedAt}`);
      return;
    }

    case 'delete': {
      const name = need(args[0], 'memory name');
      if (!flags.yes) throw new Error(`This permanently deletes memory "${name}". Re-run with --yes to confirm.`);
      deleteMemory(name, root);
      return out(`Deleted "${name}".`);
    }

    case 'mcp':
      return startMcpServer({ root, grokFactory: grok });

    default:
      throw new Error(`Unknown command "${command}". Run grok-memory --help`);
  }
}

main().catch((e) => {
  err(`grok-memory: ${e.message}`);
  process.exitCode = 1;
});
