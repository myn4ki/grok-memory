// Load a book, document or code repository into an outline tree.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';
import { chunkText, DEFAULT_CHUNK_TOKENS, outlineDocument, rebalance } from './chunk.js';
import { readEpub } from './epub.js';

const DOC_EXT = new Set(['.md', '.markdown', '.txt', '.text', '.rst', '.adoc', '.org']);

const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'target',
  'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '__pycache__', '.venv',
  'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache', '.idea', '.vscode', '.gradle', 'Pods', '.grok-memory',
]);
const IGNORED_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|go\.sum)$|\.(min\.js|min\.css|map|lock)$/;
// Never send likely secrets to the API.
const SECRET_FILES = /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)[^/]*$|\.(pem|key|p12|pfx|jks|keystore|crt|cer|der|kdbx)$|(^|\/)(credentials|secrets?)\.(json|ya?ml|toml)$/i;
// Dotfiles (.env, .npmrc, ...) are skipped; dot-directories too, except .github.
const isHidden = (name, isDir) => name.startsWith('.') && !(isDir && name === '.github');
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.svgz', '.pdf', '.zip', '.gz', '.tgz', '.bz2',
  '.xz', '.7z', '.rar', '.jar', '.war', '.class', '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.wasm', '.woff',
  '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.mov', '.avi', '.wav', '.ogg', '.webm', '.sqlite', '.db',
  '.bin', '.dat', '.pyc', '.psd', '.ai', '.sketch', '.fig', '.epub', '.mobi', '.docx', '.xlsx', '.pptx',
]);
export const MAX_FILE_BYTES = 512 * 1024;

/** Minimal .gitignore support: globs, "dir/", "/anchored", "**", "!negation". */
export function parseGitignore(text) {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((raw) => {
      let p = raw;
      const negate = p.startsWith('!');
      if (negate) p = p.slice(1);
      const dirOnly = p.endsWith('/');
      if (dirOnly) p = p.slice(0, -1);
      const anchored = p.startsWith('/') || p.includes('/');
      if (p.startsWith('/')) p = p.slice(1);
      return { negate, dirOnly, anchored, re: globToRegExp(p) };
    });
}

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function isIgnored(relPath, isDir, rules) {
  let ignored = false;
  const name = relPath.split('/').pop();
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    const hit = r.anchored ? r.re.test(relPath) : r.re.test(name);
    if (hit) ignored = !r.negate;
  }
  return ignored;
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Walk a code repository into an outline: directories → files → line-range chunks. */
export function outlineRepository(dir, { maxTokens = DEFAULT_CHUNK_TOKENS } = {}) {
  const rules = existsSync(join(dir, '.gitignore')) ? parseGitignore(readFileSync(join(dir, '.gitignore'), 'utf8')) : [];
  const stats = { files: 0, skipped: 0 };

  const walk = (abs, title) => {
    const node = { title, children: [] };
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return node;
    }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const e of entries) {
      const childAbs = join(abs, e.name);
      const rel = relative(dir, childAbs).split(sep).join('/');
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || isHidden(e.name, true) || isIgnored(rel, true, rules)) continue;
        const sub = walk(childAbs, `${rel}/`);
        if (sub.children.length) node.children.push(sub);
        continue;
      }
      if (
        !e.isFile() ||
        isHidden(e.name, false) ||
        SECRET_FILES.test(rel) ||
        IGNORED_FILES.test(rel) ||
        BINARY_EXT.has(extname(e.name).toLowerCase()) ||
        isIgnored(rel, false, rules)
      ) {
        stats.skipped++;
        continue;
      }
      const size = statSync(childAbs).size;
      if (size === 0 || size > MAX_FILE_BYTES) {
        stats.skipped++;
        continue;
      }
      const buf = readFileSync(childAbs);
      if (isBinary(buf)) {
        stats.skipped++;
        continue;
      }
      stats.files++;
      const text = buf.toString('utf8');
      const chunks = chunkText(text, { maxTokens });
      const fileNode = { title: rel, file: rel, children: chunks.map((c) => ({ title: `${rel}:${c.lineStart}-${c.lineEnd}`, file: rel, ...c })) };
      node.children.push(fileNode.children.length === 1 ? { ...fileNode.children[0], title: rel } : fileNode);
    }
    return node;
  };

  const root = walk(dir, basename(dir) || dir);
  return { root, stats };
}

/**
 * Load any supported source. Returns { kind: 'book' | 'code', title, root, stats }.
 */
export function loadSource(path, { maxTokens = DEFAULT_CHUNK_TOKENS } = {}) {
  if (!existsSync(path)) throw new Error(`Path not found: ${path}`);
  const st = statSync(path);

  if (st.isDirectory()) {
    const { root, stats } = outlineRepository(path, { maxTokens });
    if (!root.children.length) throw new Error(`No readable text files found in ${path}`);
    return { kind: 'code', title: root.title, root: rebalance(root), stats };
  }

  const ext = extname(path).toLowerCase();
  const name = basename(path);

  if (ext === '.epub') {
    const { title, chapters } = readEpub(readFileSync(path));
    const root = { title, children: [] };
    for (const ch of chapters) {
      const outline = outlineDocument(ch.text, { title: ch.title, file: ch.file, maxTokens });
      root.children.push(outline);
    }
    if (!root.children.length) throw new Error('EPUB contained no readable chapters');
    return { kind: 'book', title, root: rebalance(root), stats: { files: chapters.length, skipped: 0 } };
  }

  const buf = readFileSync(path);
  if (isBinary(buf)) {
    throw new Error(`${name} looks like a binary file. Supported: .md, .txt, .epub, source code, or a directory.`);
  }
  const text = buf.toString('utf8').replace(/^﻿/, '');

  if (DOC_EXT.has(ext)) {
    const firstHeading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
    const root = outlineDocument(text, { title: firstHeading || name, file: name, maxTokens });
    return { kind: 'book', title: root.title, root: rebalance(root), stats: { files: 1, skipped: 0 } };
  }

  const chunks = chunkText(text, { maxTokens });
  const root = { title: name, file: name, children: chunks.map((c) => ({ title: `${name}:${c.lineStart}-${c.lineEnd}`, file: name, ...c })) };
  return { kind: 'code', title: name, root: rebalance(root), stats: { files: 1, skipped: 0 } };
}
