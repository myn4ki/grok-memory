import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bm25, tokenize } from '../src/search.js';

test('tokenize splits identifiers, drops stopwords and adds accent-free variants', () => {
  assert.deepEqual(tokenize('The getUserById function'), ['get', 'user', 'id', 'function']);
  assert.deepEqual(tokenize('Gia Cát Lượng'), ['gia', 'cát', 'cat', 'lượng', 'luong']);
  assert.deepEqual(tokenize('Đà Nẵng'), ['đà', 'da', 'nẵng', 'nang']);
  assert.deepEqual(tokenize('東京'), ['東', '京']);
});

test('Bm25 ranks the most relevant document first', () => {
  const index = new Bm25([
    { id: 'a', text: 'The lamp powers every flower in the garden.' },
    { id: 'b', text: 'Alice found a brass gate behind the library.' },
    { id: 'c', text: 'Payment service calls the billing gateway.' },
  ]);
  assert.equal(index.search('who powers the flowers lamp')[0].id, 'a');
  assert.equal(index.search('billing payment')[0].id, 'c');
  assert.deepEqual(index.search('zebra'), []);
});

test('Bm25 matches Vietnamese queries typed without accents', () => {
  const index = new Bm25([
    { id: 'x', text: 'Gia Cát Lượng mượn tên bằng thuyền cỏ.' },
    { id: 'y', text: 'Tào Tháo thua trận Xích Bích.' },
  ]);
  assert.equal(index.search('gia cat luong muon ten')[0].id, 'x');
  assert.equal(index.search('Xích Bích')[0].id, 'y');
});
