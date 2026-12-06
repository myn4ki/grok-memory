import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { decodeEntities, htmlToText, readEpub, readZip } from '../src/epub.js';

/** Build a minimal ZIP (no CRC check needed by our reader). */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content, compress] of files) {
    const raw = Buffer.from(content);
    const data = compress ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(compress ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(compress ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const chapter = (title, body) =>
  `<?xml version="1.0"?><html><head><title>${title}</title><style>p{}</style></head><body><h1>${title}</h1><p>${body}</p></body></html>`;

test('readZip reads stored and deflated entries', () => {
  const z = readZip(zip([['a.txt', 'hello', false], ['b.txt', 'world'.repeat(50), true]]));
  assert.equal(z.get('a.txt')().toString(), 'hello');
  assert.equal(z.get('b.txt')().toString(), 'world'.repeat(50));
});

test('htmlToText keeps headings and paragraphs, drops markup', () => {
  const t = htmlToText('<html><head><title>x</title></head><body><h2>Title <em>here</em></h2><p>One &amp; two</p><p>Three<br/>four</p><script>bad()</script></body></html>');
  assert.equal(t, '## Title here\n\nOne & two\n\nThree\nfour');
  assert.equal(decodeEntities('&#x1F600; &#233; &nbsp;'), '😀 é  ');
});

test('readEpub follows the OPF spine order', () => {
  const epub = zip([
    ['mimetype', 'application/epub+zip', false],
    ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>', true],
    [
      'OEBPS/content.opf',
      `<package><metadata><dc:title>Test &amp; Book</dc:title></metadata><manifest>
        <item id="c1" href="text/one.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="text/two.xhtml" media-type="application/xhtml+xml"/>
        <item id="css" href="style.css" media-type="text/css"/>
      </manifest><spine><itemref idref="c2"/><itemref idref="c1"/></spine></package>`,
      true,
    ],
    ['OEBPS/text/one.xhtml', chapter('First', 'Alpha text.'), true],
    ['OEBPS/text/two.xhtml', chapter('Second', 'Beta text.'), true],
  ]);
  const book = readEpub(epub);
  assert.equal(book.title, 'Test & Book');
  assert.deepEqual(book.chapters.map((c) => c.title), ['Second', 'First']);
  assert.match(book.chapters[1].text, /Alpha text\./);
  assert.equal(book.chapters[0].file, 'OEBPS/text/two.xhtml');
});

test('readZip rejects non-zip input', () => {
  assert.throws(() => readZip(Buffer.from('not a zip file at all, definitely not')), /Not a ZIP/);
});
