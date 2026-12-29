'use strict';
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const config = loadConfig();
if (config.apiKeyHashes.size === 0) {
  console.error('TG_API_KEYS kosong: isi format "key:scope1+scope2" (lihat .env.example)');
  process.exit(1);
}
const app = createApp(config);
app.listen(config.port, config.host, () => {
  console.log(`tg-gateway-agent-ai PR1 dummy di http://${config.host}:${config.port} mode=${config.mode}`);
});
