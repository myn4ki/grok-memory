// Splitting text into size-bounded chunks and books into a heading outline.
import { estimateTokens } from './util.js';

export const DEFAULT_CHUNK_TOKENS = 1200;

/**
 * Split text into chunks of at most ~maxTokens, preferring to cut at blank lines.
 * Returns [{ text, lineStart, lineEnd }] with 1-based, inclusive line numbers.
 */
export function chunkText(text, { maxTokens = DEFAULT_CHUNK_TOKENS, firstLine = 1 } = {}) {
  const maxChars = maxTokens * 4;
  const lines = String(text).split(/\r?\n/);
  const chunks = [];
  let buf = [];
  let bufStart = firstLine;
  let size = 0;
  let lastBlank = -1; // index in buf of the last blank line

  const flush = (count = buf.length) => {
    const part = buf.slice(0, count);
    const body = part.join('\n');
    if (body.trim()) chunks.push({ text: body, lineStart: bufStart, lineEnd: bufStart + part.length - 1 });
    bufStart += part.length;
    buf = buf.slice(count);
    size = buf.reduce((n, l) => n + l.length + 1, 0);
    lastBlank = -1;
    buf.forEach((l, i) => {
      if (!l.trim()) lastBlank = i;
    });
  };

  for (let line of lines) {
    // Hard-wrap pathological lines (minified code, giant paragraphs without newlines).
    while (line.length > maxChars) {
      if (buf.length) flush();
      buf.push(line.slice(0, maxChars));
      flush();
      bufStart -= 1; // the remainder continues on the same source line
      line = line.slice(maxChars);
    }
    if (size + line.length + 1 > maxChars && buf.length) {
      if (lastBlank > buf.length / 2) flush(lastBlank + 1);
      else flush();
    }
    buf.push(line);
    size += line.length + 1;
    if (!line.trim()) lastBlank = buf.length - 1;
  }
  if (buf.length) flush();
  return chunks;
}

// "Chapter 12", "CHƯƠNG IV: ...", "Hồi 3", "Part II", "Prologue", "Lời mở đầu"...
// Numbered keywords must be followed by digits or UPPERCASE roman numerals, so prose such as
// "Part of the plan" or "Phần mềm này" is never mistaken for a heading.
const NUMBERED_RE = /^\s*(chapter|chương|chuong|hồi|part|phần|book|quyển|tập|section)\s*[.:\-–—]?\s*(.*)$/i;
const NUMBER_RE = /^(\d+|[IVXLCDM]+)(?=$|\s|[.:\-–—)])/;
const UNNUMBERED_RE = /^\s*(prologue|epilogue|lời mở đầu|lời nói đầu|phần kết|vĩ thanh)\s*([.:\-–—].*)?$/i;

function isChapterLine(line) {
  if (line.length > 100) return false;
  const m = line.match(NUMBERED_RE);
  if (m && NUMBER_RE.test(m[2])) return true;
  return UNNUMBERED_RE.test(line);
}

/** Detect a heading line. Returns { level, title } or null. */
export function detectHeading(line) {
  const md = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
  if (md) return { level: md[1].length, title: md[2].trim() };
  if (isChapterLine(line)) {
    const lvl = /^\s*(part|phần|book|quyển|tập)/i.test(line) ? 1 : 2;
    return { level: lvl, title: line.trim() };
  }
  return null;
}

/**
 * Turn a long document into an outline: { title, children } where leaves carry
 * { text, lineStart, lineEnd, file }.
 */
export function outlineDocument(text, { title, file, maxTokens = DEFAULT_CHUNK_TOKENS } = {}) {
  const lines = String(text).split(/\r?\n/);
  const root = { title, file, children: [], level: 0 };
  const stack = [root];
  let section = null; // { node, startLine, lines }

  const closeSection = () => {
    if (!section) return;
    const body = section.lines.join('\n');
    for (const c of chunkText(body, { maxTokens, firstLine: section.startLine })) {
      section.node.children.push({ title: `${section.node.title} (lines ${c.lineStart}-${c.lineEnd})`, file, ...c });
    }
    section = null;
  };

  section = { node: root, startLine: 1, lines: [] };
  lines.forEach((line, i) => {
    const h = detectHeading(line);
    if (!h) {
      section.lines.push(line);
      return;
    }
    closeSection();
    while (stack.length > 1 && stack.at(-1).level >= h.level) stack.pop();
    const node = { title: h.title, file, children: [], level: h.level };
    stack.at(-1).children.push(node);
    stack.push(node);
    section = { node, startLine: i + 1, lines: [line] };
  });
  closeSection();

  // Text before the first heading becomes an "Opening" section if headings exist.
  const leading = root.children.filter((c) => c.text !== undefined);
  if (leading.length && leading.length !== root.children.length) {
    const opening = { title: 'Opening', file, children: leading };
    root.children = [opening, ...root.children.filter((c) => c.text === undefined)];
  }
  pruneEmpty(root);
  return root;
}

function pruneEmpty(node) {
  if (!node.children) return true;
  node.children = node.children.filter((c) => pruneEmpty(c));
  return node.children.length > 0;
}

/** Group nodes with too many children into sub-groups so the tree stays navigable. */
export function rebalance(node, maxChildren = 20) {
  if (!node.children) return node;
  node.children.forEach((c) => rebalance(c, maxChildren));
  while (node.children.length > maxChildren) {
    const groups = [];
    for (let i = 0; i < node.children.length; i += maxChildren) {
      const slice = node.children.slice(i, i + maxChildren);
      groups.push({
        title: `${node.title}: part ${groups.length + 1} (${shortTitle(slice[0])} … ${shortTitle(slice.at(-1))})`,
        file: node.file,
        children: slice,
      });
    }
    node.children = groups;
  }
  return node;
}

const shortTitle = (n) => (n.title.length > 40 ? `${n.title.slice(0, 39)}…` : n.title);

export const tokensOf = (node) =>
  node.text !== undefined ? estimateTokens(node.text) : node.children.reduce((n, c) => n + tokensOf(c), 0);
