import { createDb } from '@factory/db';
import { createNotifier, createProvider, runBillingDue, runReconciliation } from './billing';
import { createEmailHandler, EMAIL_JOB } from './email';
import { runMonitor } from './monitor';
import { purgeAndNotify } from './purge';
import { runOnce } from './runner';

const url = process.env.DATABASE_URL;
const server = process.env.EMAIL_SERVER;
const from = process.env.EMAIL_FROM;
if (!url) throw new Error('DATABASE_URL is required');
if (!server || !from) throw new Error('EMAIL_SERVER and EMAIL_FROM are required');

const { db, close } = createDb(url);
const handlers = { [EMAIL_JOB]: createEmailHandler({ from, transport: server }) };
const alertEmail = process.env.ALERT_EMAIL;
if (!alertEmail) console.warn('ALERT_EMAIL is not set: alerts are disabled');
// Billing runs only if the product declares a payment provider (product.config.yaml `payments`, env BILLING_PROVIDER).
const provider = createProvider(db, process.env);
const billing = provider ? { db, provider, notify: createNotifier(db) } : null;
if (!billing) console.log('Billing disabled (BILLING_PROVIDER not set)');
let lastBilling = 0;
let lastReconcile = 0;
let lastMonitor = 0;
let lastPurge = 0;
let stop = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stop = true; });

console.log('Worker started');
while (!stop) {
  if (alertEmail && Date.now() - lastMonitor >= 60_000) {
    lastMonitor = Date.now();
    await runMonitor(db, { alertEmail }).catch((error) => console.error('monitor failed', error instanceof Error ? error.message : error));
  }
  if (Date.now() - lastPurge >= 3_600_000) {
    lastPurge = Date.now();
    await purgeAndNotify(db).catch((error) => console.error('purge failed', error instanceof Error ? error.message : error));
  }
  if (billing && Date.now() - lastBilling >= 3_600_000) {
    lastBilling = Date.now();
    await runBillingDue(billing, alertEmail).catch((error) => console.error('billing failed', error instanceof Error ? error.message : error));
  }
  if (billing && Date.now() - lastReconcile >= 86_400_000) {
    lastReconcile = Date.now();
    await runReconciliation(billing, alertEmail).catch((error) => console.error('reconciliation failed', error instanceof Error ? error.message : error));
  }
  const result = await runOnce(db, handlers);
  if (result === 'idle') await new Promise((r) => setTimeout(r, 2000));
  else console.log(`job ${result}`);
}
await close();
