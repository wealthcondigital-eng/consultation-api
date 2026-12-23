import { createApp } from './app.js';
import { config } from './config/env.js';
import { initStore } from './store/index.js';

async function main() {
  // Before listening. On `STORAGE=mongo` this opens the connection, and a
  // request arriving on a dead database would look like a broken API rather
  // than a server that has not finished starting. On `memory` it is instant.
  const closeStore = await initStore();

  // Loopback in production (`HOST=127.0.0.1`): only nginx should reach it.
  const host = process.env.HOST?.trim() || '0.0.0.0';
  const server = createApp().listen(config.port, host, () => {
    console.log(`[api] listening on http://${host}:${config.port}`);
    if (config.sms.dryRun) {
      console.log('[api] SMS_DRY_RUN is on - codes are printed, not texted');
    }
    if (config.storage === 'memory') {
      console.log('[api] users and codes are lost when this process stops');
    }
  });

  // Ctrl-C during development and a container stop in production arrive as the
  // same two signals; both should drain rather than drop in-flight requests.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      console.log(`[api] ${signal} received, shutting down`);
      server.close(async () => {
        await closeStore();
        process.exit(0);
      });
    });
  }
}

main().catch((error) => {
  console.error('[api] failed to start:', error.message);
  process.exit(1);
});
