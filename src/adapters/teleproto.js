'use strict';
// Stub adapter teleproto. Login asli dikerjakan PR 2; PR 1 tidak connect
// ke Telegram sama sekali. teleproto hanya di-import dinamis saat connect
// supaya jalur dummy/test tetap ringan.
class TeleprotoAdapter {
  async connect() {
    const err = new Error('login asli belum diimplementasikan (PR 2)');
    err.code = 'not_implemented';
    throw err;
  }
  async status() { return { state: 'needs_login', adapter: 'teleproto', dummy: false }; }
}
module.exports = { TeleprotoAdapter };
