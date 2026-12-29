'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { signWebhook } = require('../src/utils/webhook');
const { TgGatewayClient, TgGatewayError } = require('../clients/node/tg-gateway-client');
const { createReceiver } = require('../examples/webhook-receiver');

const ADMIN = 'dummy-admin-key', AGENT = 'dummy-agent-key';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pr4-'));

async function startApp(envExtra = {}) {
  const config = loadConfig({
    TG_SEND_DELAY_MIN_MS: '0', TG_SEND_DELAY_MAX_MS: '0', TG_MOCK_LOGIN_DELAY_MS: '10',
    TG_DATA_DIR: tmp(),
    TG_API_KEYS: `${ADMIN}:read+send+admin,${AGENT}:read+send`,
    ...envExtra,
  });
  const app = createApp(config);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  return { app, server, base: `http://127.0.0.1:${server.address().port}` };
}
const close = (server) => { server.close(); if (server.closeAllConnections) server.closeAllConnections(); };
const run = (cmd, args, env) => new Promise((resolve) => {
  execFile(cmd, args, { env: { ...process.env, ...env }, timeout: 20000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
});

// ---------- Client Node ----------
test('client node: health/session/chats/history/policy lawan dummy', async () => {
  const { server, base } = await startApp();
  const gw = new TgGatewayClient({ baseUrl: base, apiKey: ADMIN });
  assert.equal((await gw.health()).service, 'tg-gateway-agent-ai');
  assert.equal((await gw.sessionStatus()).adapter, 'mock');
  assert.ok((await gw.listChats(2)).chats.length === 2);
  assert.ok((await gw.history('user:111', 3)).messages.length === 3);
  assert.equal((await gw.getPolicy()).mode, 'observe');
  assert.equal((await gw.updatePolicy({ mode: 'draft' })).mode, 'draft');
  close(server);
});
test('client node: draft flow + error policy berkode, key tidak bocor', async () => {
  const { server, base } = await startApp({ TG_MODE: 'draft' });
  const agent = new TgGatewayClient({ baseUrl: base, apiKey: AGENT });
  const admin = new TgGatewayClient({ baseUrl: base, apiKey: ADMIN });
  const r = await agent.sendMessage('user:111', 'draft dari client', { idempotencyKey: 'c-1' });
  assert.equal(r.status, 'pending');
  const dup = await agent.sendMessage('user:111', 'draft dari client', { idempotencyKey: 'c-1' });
  assert.equal(dup.draft_id, r.draft_id);
  assert.equal((await admin.listDrafts('pending')).drafts.length, 1);
  const approved = await admin.approveDraft(r.draft_id);
  assert.equal(approved.status, 'sent');
  const r2 = await agent.sendMessage('user:111', 'draft kedua', { idempotencyKey: 'c-2' });
  assert.equal((await admin.rejectDraft(r2.draft_id)).status, 'rejected');
  await admin.updatePolicy({ mode: 'observe' });
  await assert.rejects(agent.sendMessage('user:111', 'halo'), (e) => {
    assert.ok(e instanceof TgGatewayError);
    assert.equal(e.status, 403);
    assert.equal(e.code, 'mode_observe');
    assert.ok(!String(e.message).includes(AGENT));
    return true;
  });
  close(server);
});
test('client node: verifyWebhook valid, palsu, dan basi ditolak', () => {
  const raw = JSON.stringify({ event: 'message.received' });
  const { timestamp, signature } = signWebhook('dummy-secret', raw);
  assert.equal(TgGatewayClient.verifyWebhook(raw, timestamp, signature, 'dummy-secret'), true);
  assert.equal(TgGatewayClient.verifyWebhook(raw, timestamp, 'v1=' + '0'.repeat(64), 'dummy-secret'), false);
  assert.equal(TgGatewayClient.verifyWebhook(raw + 'x', timestamp, signature, 'dummy-secret'), false);
  const old = signWebhook('dummy-secret', raw, timestamp - 3600);
  assert.equal(TgGatewayClient.verifyWebhook(raw, old.timestamp, old.signature, 'dummy-secret'), false);
});

// ---------- Client Python ----------
test('client python: health/send draft/policy/verify lawan dummy', async (t) => {
  if (spawnSync('python3', ['--version']).error) return t.skip('python3 tidak tersedia');
  const { server, base } = await startApp({ TG_MODE: 'draft' });
  const script = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'clients', 'python'))})
from tg_gateway_client import TgGatewayClient, TgGatewayError
gw = TgGatewayClient(api_key=os.environ["K"], base_url=os.environ["B"])
agent = TgGatewayClient(api_key=os.environ["A"], base_url=os.environ["B"])
out = {"health": gw.health()["service"], "mode": gw.get_policy()["mode"]}
r = agent.send_message("user:111", "dari python", idempotency_key="py-1")
out["draft_status"] = r["status"]
out["drafts"] = len(gw.list_drafts("pending")["drafts"])
out["verify_bad"] = TgGatewayClient.verify_webhook("{}", 0, "v1=00", "s")
try:
    TgGatewayClient(api_key="salah", base_url=os.environ["B"]).get_policy()
    out["error"] = None
except TgGatewayError as e:
    out["error"] = [e.status, e.code]
print(json.dumps(out))
`;
  const r = await run('python3', ['-c', script], { K: ADMIN, A: AGENT, B: base });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.health, 'tg-gateway-agent-ai');
  assert.equal(out.mode, 'draft');
  assert.equal(out.draft_status, 'pending');
  assert.equal(out.drafts, 1);
  assert.equal(out.verify_bad, false);
  assert.deepEqual(out.error, [401, 'unauthorized']);
  close(server);
});

// ---------- Client PHP ----------
test('client php: sintaks + health/send lawan dummy bila php tersedia', async (t) => {
  if (spawnSync('php', ['-v']).error) return t.skip('php tidak tersedia di mesin ini');
  const lint = await run('php', ['-l', path.join(__dirname, '..', 'clients', 'php', 'TgGatewayClient.php')], {});
  assert.equal(lint.code, 0, lint.stderr + lint.stdout);
  const { server, base } = await startApp({ TG_MODE: 'draft' });
  const script = `<?php
require ${JSON.stringify(path.join(__dirname, '..', 'clients', 'php', 'TgGatewayClient.php'))};
$gw = new TgGatewayClient(getenv('K'), getenv('B'));
$agent = new TgGatewayClient(getenv('A'), getenv('B'));
$r = $agent->sendMessage('user:111', 'dari php', null, 'php-1');
echo json_encode(['health' => $gw->health()['service'], 'draft' => $r['status'],
  'verify_bad' => TgGatewayClient::verifyWebhook('{}', 0, 'v1=00', 's')]);
`;
  const file = path.join(tmp(), 'uji.php');
  fs.writeFileSync(file, script);
  const r = await run('php', [file], { K: ADMIN, A: AGENT, B: base });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.health, 'tg-gateway-agent-ai');
  assert.equal(out.draft, 'pending');
  assert.equal(out.verify_bad, false);
  close(server);
});

// ---------- agent-connect ----------
test('agent-connect: QR PNG tersimpan, connected, run kedua tanpa QR baru', async () => {
  const { server, base } = await startApp({ TG_MOCK_LOGIN_DELAY_MS: '300' });
  const dir = tmp();
  const qr = path.join(dir, 'qr.png');
  const helper = path.join(__dirname, '..', 'scripts', 'agent-connect.js');
  const env = { TG_GATEWAY_URL: base, TG_ADMIN_KEY: ADMIN };
  const r1 = await run(process.execPath, [helper, '--qr', qr, '--timeout', '10', '--poll-ms', '100'], env);
  assert.equal(r1.code, 0, r1.stderr);
  assert.match(r1.stdout, /QR_SAVED=/);
  assert.match(r1.stdout, /STATUS=connected/);
  assert.ok(!r1.stdout.includes(ADMIN) && !r1.stderr.includes(ADMIN));
  const png = fs.readFileSync(qr);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]); // signature PNG
  assert.equal(fs.statSync(qr).mode & 0o777, 0o600);
  // Run kedua: key dari file agent-keys.json, sudah connected, tanpa QR baru.
  const keysFile = path.join(dir, 'agent-keys.json');
  fs.writeFileSync(keysFile, JSON.stringify({ admin_key: ADMIN }), { mode: 0o600 });
  const r2 = await run(process.execPath, [helper, '--qr', qr, '--timeout', '10'],
    { TG_GATEWAY_URL: base, TG_ADMIN_KEY: '', TG_AGENT_KEYS_FILE: keysFile });
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, /STATUS=connected/);
  assert.ok(!r2.stdout.includes('QR_SAVED'));
  close(server);
});
test('agent-connect: timeout rapi + unreachable berkode jelas', async () => {
  const { server, base } = await startApp({ TG_MOCK_LOGIN_DELAY_MS: '60000' });
  const helper = path.join(__dirname, '..', 'scripts', 'agent-connect.js');
  const qr = path.join(tmp(), 'qr.png');
  const r = await run(process.execPath, [helper, '--qr', qr, '--timeout', '1', '--poll-ms', '100'],
    { TG_GATEWAY_URL: base, TG_ADMIN_KEY: ADMIN });
  assert.equal(r.code, 5);
  assert.match(r.stdout, /STATUS=timeout/);
  assert.ok(fs.existsSync(qr));
  close(server);
  const r2 = await run(process.execPath, [helper, '--timeout', '2'],
    { TG_GATEWAY_URL: 'http://127.0.0.1:9', TG_ADMIN_KEY: ADMIN });
  assert.equal(r2.code, 2);
  assert.match(r2.stdout, /STATUS=unreachable/);
});

// ---------- Contoh webhook receiver ----------
test('webhook-receiver: signature valid diterima, duplikat diabaikan, palsu 401', async () => {
  const events = [];
  const server = createReceiver({ secret: 'dummy-secret', onEvent: p => events.push(p) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  const payload = JSON.stringify({
    event_id: 'evt-uji-1', event: 'message.received',
    data: { message: { chat_id: 'user:111', sender_id: '111', text: 'halo',
      trust: { untrusted_content: true, command_allowed: false } } },
  });
  const { timestamp, signature } = signWebhook('dummy-secret', payload);
  const post = (sig) => fetch(url, {
    method: 'POST', body: payload,
    headers: { 'Content-Type': 'application/json', 'X-TG-Timestamp': String(timestamp), 'X-TG-Signature': sig },
  });
  assert.equal((await post(signature)).status, 200);
  assert.equal((await post(signature)).status, 200); // retry gateway: dedupe
  assert.equal(events.length, 1);
  assert.equal((await post('v1=' + '0'.repeat(64))).status, 401);
  assert.equal(events.length, 1);
  close(server);
});
