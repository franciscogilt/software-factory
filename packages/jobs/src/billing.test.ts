import { PGlite } from '@electric-sql/pglite';
import { SIM_TOKENS, SimulatedProvider, subscribe, type Notice } from '@factory/billing';
import { jobs, type AnyPgDb } from '@factory/db';
import * as schema from '../../db/src/schema';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { createNotifier, createProvider, noticeEmail, runBillingDue, runReconciliation } from './billing';

let db: AnyPgDb;
let org: string;

beforeEach(async () => {
  const pg = new PGlite();
  db = drizzle(pg, { schema }) as unknown as AnyPgDb;
  await migrate(drizzle(pg, { schema }), { migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)) });
  const [o] = await db.insert(schema.organizations).values({ name: 'Salón Demo' }).returning();
  org = o!.id;
  const people = await db.insert(schema.users).values([{ email: 'duena@example.test' }, { email: 'admin@example.test' }, { email: 'empleado@example.test' }]).returning();
  await db.insert(schema.memberships).values([
    { organizationId: org, userId: people[0]!.id, role: 'owner' },
    { organizationId: org, userId: people[1]!.id, role: 'admin' },
    { organizationId: org, userId: people[2]!.id, role: 'member' },
  ]);
  await db.insert(schema.billingPlans).values({ code: 'basic', name: 'Básico', priceMinor: 100_000, currency: 'DOP' });
});

const emails = async () => (await db.select().from(jobs).where(eq(jobs.type, 'email.send'))).map((j) => j.payload as { to: string; subject: string; text: string });

describe('provider from the environment', () => {
  it('is off unless the product declares one, and needs a webhook secret', () => {
    expect(createProvider(db, {})).toBeNull();
    expect(() => createProvider(db, { BILLING_PROVIDER: 'simulated' })).toThrow(/BILLING_WEBHOOK_SECRET/);
    expect(createProvider(db, { BILLING_PROVIDER: 'simulated', BILLING_WEBHOOK_SECRET: 's', NODE_ENV: 'test' })?.name).toBe('simulated');
    expect(() => createProvider(db, { BILLING_PROVIDER: 'paypal', BILLING_WEBHOOK_SECRET: 's' })).toThrow(/Unknown/);
  });
});

describe('customer notices', () => {
  it('go to owners and admins only, once per notice', async () => {
    const notify = createNotifier(db);
    const n: Notice = { organizationId: org, kind: 'payment_failed', data: { reason: 'card_declined', nextRetry: '2026-03-01T12:00:00.000Z', amount: 100_000, currency: 'DOP' } };
    await notify(n);
    await notify(n);
    const sent = await emails();
    expect(sent.map((e) => e.to).sort()).toEqual(['admin@example.test', 'duena@example.test']);
    expect(sent[0]!.text).toContain('1 de marzo de 2026');
    expect(sent[0]!.text).toMatch(/RD\$|DOP/);
  });
  it('every notice kind has a Spanish and English text without card data', () => {
    for (const kind of ['payment_succeeded', 'payment_failed', 'trial_ending', 'subscription_canceled', 'plan_changed'] as const) {
      const e = noticeEmail({ organizationId: org, kind, data: { invoice: 'F-000007', amount: 100_000, currency: 'DOP', plan: 'Básico', nextRetry: '2026-03-01T00:00:00Z', trialEndsAt: '2026-03-01T00:00:00Z', reason: 'payment_failed', effective: 'now', hasPaymentMethod: 1 } });
      expect(e.subject.length, kind).toBeGreaterThan(5);
      expect(e.text, kind).toContain('---');
      expect(e.text, kind).not.toMatch(/\b\d{13,19}\b/);
    }
  });
});

describe('background runs', () => {
  it('a renewal run charges and emails the receipt through the queue', async () => {
    const provider = new SimulatedProvider(db, 's');
    let clock = new Date('2026-01-31T12:00:00Z');
    const deps = { db, provider, notify: createNotifier(db), now: () => clock };
    await subscribe(deps, { organizationId: org, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok });
    clock = new Date('2026-02-28T12:00:00Z');
    expect((await runBillingDue(deps)).renewed).toBe(1);
    const receipt = (await emails()).find((e) => e.subject.includes('F-000002'));
    expect(receipt).toBeDefined();
  });
  it('reconciliation differences are audited and alerted once a day', async () => {
    const provider = new SimulatedProvider(db, 's');
    const now = new Date('2026-02-01T00:00:00Z');
    const deps = { db, provider, notify: async () => {}, now: () => now };
    await db.insert(schema.simulatedCharges).values({ ref: 'stray', idempotencyKey: 'not-ours', amountMinor: 50, currency: 'DOP', status: 'succeeded', createdAt: now });
    expect(await runReconciliation(deps, 'alertas@example.test', now)).toHaveLength(1);
    await runReconciliation(deps, 'alertas@example.test', now);
    const alerts = (await emails()).filter((e) => e.to === 'alertas@example.test');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).toContain('not-ours');
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'billing.reconcile_mismatch'));
    expect(audit.length).toBeGreaterThan(0);
  });
  it('no differences, no alert', async () => {
    const provider = new SimulatedProvider(db, 's');
    const deps = { db, provider, notify: async () => {} };
    expect(await runReconciliation(deps, 'alertas@example.test')).toEqual([]);
    expect(await emails()).toEqual([]);
  });
});

describe('alerts that need a person', () => {
  it('a charge after cancellation is emailed to ALERT_EMAIL once a day', async () => {
    const provider = new SimulatedProvider(db, 's');
    let clock = new Date('2026-01-31T12:00:00Z');
    await subscribe({ db, provider, notify: async () => {}, now: () => clock }, { organizationId: org, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok });
    clock = new Date('2026-02-28T12:00:00Z');
    const racing = { name: provider.name, charge: async (i: Parameters<typeof provider.charge>[0]) => { const r = await provider.charge(i); await db.update(schema.subscriptions).set({ status: 'canceled' }).where(eq(schema.subscriptions.organizationId, org)); return r; }, listCharges: provider.listCharges.bind(provider), verifyWebhook: provider.verifyWebhook.bind(provider), isValidToken: provider.isValidToken.bind(provider) };
    const deps = { db, provider: racing, notify: async () => {}, now: () => clock };
    await runBillingDue(deps, 'alertas@example.test', clock);
    const alerts = (await emails()).filter((e) => e.to === 'alertas@example.test');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.text).toContain('Reembolsar');
  });
  it('English dates are human dates, not ISO strings', () => {
    const e = noticeEmail({ organizationId: org, kind: 'payment_failed', data: { reason: 'x', nextRetry: '2026-03-01T00:00:00.000Z', amount: 100, currency: 'DOP' } });
    expect(e.text).toContain('March 1, 2026');
    expect(e.text).not.toContain('2026-03-01T');
  });
});

describe('simulated provider in production', () => {
  it('is refused unless explicitly allowed (staging and demos only)', () => {
    expect(() => createProvider(db, { BILLING_PROVIDER: 'simulated', BILLING_WEBHOOK_SECRET: 's', NODE_ENV: 'production' })).toThrow(/refused outside development and tests/);
    expect(createProvider(db, { BILLING_PROVIDER: 'simulated', BILLING_WEBHOOK_SECRET: 's', NODE_ENV: 'production', BILLING_ALLOW_SIMULATED: 'yes' })?.name).toBe('simulated');
  });
});

describe('simulated provider guard and notice texts', () => {
  it('refuses the simulated provider when NODE_ENV is missing or unexpected', () => {
    for (const NODE_ENV of [undefined, '', 'staging', 'prod']) expect(() => createProvider(db, { BILLING_PROVIDER: 'simulated', BILLING_WEBHOOK_SECRET: 's', NODE_ENV } as NodeJS.ProcessEnv)).toThrow(/refused outside/);
    expect(createProvider(db, { BILLING_PROVIDER: 'simulated', BILLING_WEBHOOK_SECRET: 's', NODE_ENV: 'Test' } as NodeJS.ProcessEnv)).not.toBeNull();
    expect(createProvider(db, { BILLING_PROVIDER: 'simulated', BILLING_WEBHOOK_SECRET: 's', NODE_ENV: 'production', BILLING_ALLOW_SIMULATED: 'yes' } as NodeJS.ProcessEnv)).not.toBeNull();
  });
  it('explains a trial that ended without a payment method in both languages', () => {
    const e = noticeEmail({ organizationId: org, kind: 'subscription_canceled', data: { reason: 'trial_ended' } });
    expect(e.text).toMatch(/prueba gratis terminó/);
    expect(e.text).toMatch(/free trial ended/);
    expect(noticeEmail({ organizationId: org, kind: 'trial_ending', data: { trialEndsAt: '2026-03-01T00:00:00Z' } }, ['en']).subject).toBe('Your free trial ends soon');
  });
});
