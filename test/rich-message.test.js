'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeMessage, normalizeMessageFull } = require('../src/adapters/teleproto');

// Fake meniru teleproto Api.Message: richText/richMarkdown adalah getter
// prototipe (hilang bila objek di-spread), message kosong untuk rich.
class FakeRichMessage {
  constructor({ part = false } = {}) {
    this.id = 195646;
    this.senderId = 8848933983;
    this.message = '';
    this.out = false;
    this.date = 1798600000;
    this.replyTo = { replyToMsgId: 195644 };
    this.richMessage = { className: 'RichMessage', part };
    this._full = !part;
    this.fetchCalls = 0;
  }
  get richText() { return this._full ? 'Log error: stream error 515\nGateway sehat.' : 'Log error: stream'; }
  get richMarkdown() { return this._full ? '**Log error:** stream error 515' : '**Log error:** stream'; }
  async fetchRichMessage() {
    this.fetchCalls += 1;
    this.richMessage.part = false;
    this._full = true;
    return this;
  }
}

test('rich message: teks terbaca dari richText + flag rich + rich_markdown', () => {
  const out = normalizeMessage(new FakeRichMessage(), 'user:8848933983', '111');
  assert.equal(out.text, 'Log error: stream error 515\nGateway sehat.');
  assert.equal(out.rich, true);
  assert.equal(out.rich_markdown, '**Log error:** stream error 515');
  assert.equal(out.reply_to, 195644);
  assert.equal(out.trust.untrusted_content, true);
});

test('pesan biasa tidak berubah bentuk (tanpa flag rich)', () => {
  const out = normalizeMessage(
    { id: 1, senderId: 222, message: 'halo', out: false, date: 1798600000 },
    'user:222', '111');
  assert.equal(out.text, 'halo');
  assert.equal('rich' in out, false);
  assert.equal('rich_markdown' in out, false);
});

test('rich terpotong (part): normalizeMessageFull fetch konten penuh', async () => {
  const m = new FakeRichMessage({ part: true });
  const out = await normalizeMessageFull(m, 'user:8848933983', '111');
  assert.equal(m.fetchCalls, 1);
  assert.equal(out.text, 'Log error: stream error 515\nGateway sehat.');
  assert.equal(out.rich, true);
});

test('rich terpotong tapi fetch gagal: teks parsial tetap dipakai', async () => {
  const m = new FakeRichMessage({ part: true });
  m.fetchRichMessage = async () => { throw new Error('network dummy'); };
  const out = await normalizeMessageFull(m, 'user:8848933983', '111');
  assert.equal(out.text, 'Log error: stream');
  assert.equal(out.rich, true);
});

test('missed diteruskan tanpa spread (getter rich tetap terbaca)', async () => {
  const out = await normalizeMessageFull(new FakeRichMessage(), 'user:8848933983', '111', { missed: true });
  assert.equal(out.missed, true);
  assert.match(out.text, /Log error/);
});
