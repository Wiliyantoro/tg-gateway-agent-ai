'use strict';
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const { InstanceLock } = require('./core/instance-lock');

async function main() {
  const config = loadConfig();
  if (config.apiKeyHashes.size === 0) {
    console.error('TG_API_KEYS kosong: isi format "key:scope1+scope2" (lihat .env.example)');
    process.exit(1);
  }
  // Satu instance saja: session sama di dua proses = AUTH_KEY_DUPLICATED.
  const lock = new InstanceLock(config.dataDir);
  try { lock.acquire(); }
  catch (e) { console.error(e.message); process.exit(1); }

  const app = createApp(config);
  const { adapter } = app.locals;
  // Startup tidak memblokir health: needs_config/needs_login tetap naik,
  // tidak ada loop login dan tidak mengirim kode login sendiri.
  const status = await adapter.startup().catch(e => ({ state: 'error', login_error: e.code || 'startup_failed' }));
  const server = app.listen(config.port, config.host, () => {
    console.log(`tg-gateway-agent-ai 0.3.0 di http://${config.host}:${config.port} adapter=${config.adapter} state=${status.state} mode=${config.mode}`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`menerima ${signal}, shutdown...`);
    server.close(async () => {
      try { await adapter.disconnect(); } catch { /* abaikan */ }
      lock.release();
      process.exit(0);
    });
    setTimeout(() => { lock.release(); process.exit(0); }, 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
main().catch((e) => { console.error(e.message); process.exit(1); });
