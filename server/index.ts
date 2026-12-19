import dns from 'node:dns';
import path from 'node:path';
import { createApp } from './app.js';
import { JobStore } from './jobs.js';

// Prefer IPv4 on dual-stack/VPN networks to avoid 10s IPv6 SYN connect timeouts to provider endpoints.
dns.setDefaultResultOrder('ipv4first');

const port = Number(process.env.PORT || 3001);
const persistPath = process.env.LUCIDIO_JOBS_PATH || path.resolve(process.cwd(), '.cache/lucidio-jobs.json');
const app = createApp({ jobStore: new JobStore({ persistPath }) });

app.listen(port, () => {
  console.log(`Lucidio API listening on http://localhost:${port}`);
});
