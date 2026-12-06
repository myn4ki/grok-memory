// Okapi BM25 keyword search over memory leaves. Pure JS, Unicode-aware, accent-insensitive.

const STOP = new Set(
  'the a an and or of to in on for is are was were be been it its this that with as at by from but not no do does did have has had i you he she we they them his her their our your what which who whom how why when where can could would should will shall may might than then there here so if into about'.split(
    ' ',
  ),
);

const stripMarks = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
const CJK = /[぀-ヿ㐀-鿿가-힯]/;

/** Tokenise text: splits camelCase/snake_case, lowercases, adds accent-free variants, one token per CJK char. */
export function tokenize(text) {
  const out = [];
  const words = String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .normalize('NFC')
    .match(/[\p{L}\p{N}]+/gu);
  for (const w of words || []) {
    if (CJK.test(w)) {
      for (const ch of w) out.push(ch);
      continue;
    }
    if (w.length < 2 || STOP.has(w)) continue;
    out.push(w);
    const plain = stripMarks(w);
    if (plain !== w) out.push(plain);
  }
  return out;
}

export class Bm25 {
  constructor(docs, { k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docs = docs.map(({ id, text }) => {
      const tf = new Map();
      const tokens = tokenize(text);
      for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
      return { id, tf, len: tokens.length };
    });
    this.df = new Map();
    for (const d of this.docs) for (const t of d.tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.avgLen = this.docs.reduce((s, d) => s + d.len, 0) / (this.docs.length || 1);
  }

  /** Returns [{ id, score }] sorted by score, best first. */
  search(query, limit = 10) {
    const terms = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const scored = [];
    for (const d of this.docs) {
      let score = 0;
      for (const t of terms) {
        const f = d.tf.get(t);
        if (!f) continue;
        const df = this.df.get(t);
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += (idf * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * d.len) / this.avgLen));
      }
      if (score > 0) scored.push({ id: d.id, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
