import dns from 'node:dns';
import path from 'node:path';
import { createApp } from './app.js';
import { AuthConfigError, loadAuthConfig, resolveAuthSecrets } from './authConfig.js';
import { JobStore } from './jobs.js';

// Prefer IPv4 on dual-stack/VPN networks to avoid 10s IPv6 SYN connect timeouts to provider endpoints.
dns.setDefaultResultOrder('ipv4first');

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 3001);
const persistPath = process.env.LUCIDIO_JOBS_PATH || path.resolve(process.cwd(), '.cache/lucidio-jobs.json');
const app = createApp({ jobStore: new JobStore({ persistPath }) });

logStartupAuthStatus();

const server = app.listen(port, host, () => {
  console.log(`Lucidio API listening on http://${host}:${port}`);
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] received ${signal}, shutting down`);
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, 5_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function logStartupAuthStatus() {
  try {
    const authConfig = loadAuthConfig();
    if (!authConfig.enabled) {
      console.warn('[auth] WARNING: Authentication is disabled for local development.');
      return;
    }
    resolveAuthSecrets();
    console.log(`[auth] Google OAuth enabled (${authConfig.allowedEmails.size} allowlisted account(s), origin=${authConfig.publicOrigin})`);
  } catch (error) {
    const detail = error instanceof AuthConfigError && error.details ? `${error.message}: ${error.details}` : String(error);
    console.warn(`[auth] Authentication is not ready (API endpoints will fail closed): ${detail}`);
  }
}
