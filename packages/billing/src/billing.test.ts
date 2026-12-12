import { PGlite } from '@electric-sql/pglite';
import * as schema from '@factory/db/schema';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { signPayload, type ChargeInput, type PaymentProvider } from './provider';
import { addDays, addInterval, limitStatus, monthKey, nextRetryAt, prorateUpgrade } from './rules';
import {
  applyPayment,
  attemptCharge,
  BillingError,
  cancel,
  changePlan,
  checkLimit,
  consumeUsage,
  handleWebhook,
  listInvoices,
  listPayments,
  reconcile,
  recordUsage,
  resume,
  runDue,
  subscribe,
  updatePaymentMethod,
  type BillingDeps,
  type Notice,
} from './service';
import { SIM_TOKENS, SimulatedProvider } from './simulated';

const SECRET = 'test-webhook-secret';
const T0 = new Date('2026-01-31T12:00:00Z');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;
let clock: Date;
let notices: Notice[];
let provider: SimulatedProvider;
let deps: BillingDeps;
let orgA: string;
let orgB: string;

beforeEach(async () => {
  db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)) });
  const [a, b] = await db.insert(schema.organizations).values([{ name: 'Salón Demo' }, { name: 'Barbería Demo' }]).returning();
  orgA = a!.id;
  orgB = b!.id;
  await db.insert(schema.billingPlans).values([
    { code: 'free', name: 'Gratis', priceMinor: 0, currency: 'DOP', limits: { members: 1, appointments_per_month: 20 } },
    { code: 'basic', name: 'Básico', priceMinor: 100_000, currency: 'DOP', limits: { members: 3, appointments_per_month: 200 } },
    { code: 'pro', name: 'Pro', priceMinor: 250_000, currency: 'DOP', limits: { members: 10 } },
    { code: 'trial', name: 'Básico con prueba', priceMinor: 100_000, currency: 'DOP', trialDays: 14 },
    { code: 'usd', name: 'Internacional', priceMinor: 2_000, currency: 'USD' },
  ]);
  clock = T0;
  notices = [];
  provider = new SimulatedProvider(db, SECRET);
  deps = { db, provider, notify: async (n) => void notices.push(n), now: () => clock };
});

const charges = () => db.select().from(schema.simulatedCharges);
const sub = async (org: string) => (await db.select().from(schema.subscriptions).where(eq(schema.subscriptions.organizationId, org)))[0]!;
const setCard = (org: string, ref: string) => db.update(schema.subscriptions).set({ paymentMethodRef: ref }).where(eq(schema.subscriptions.organizationId, org));
const join = (org: string, plan: string, ref: string | null = SIM_TOKENS.ok) => subscribe(deps, { organizationId: org, planCode: plan, paymentMethodRef: ref });
const charge = (over: Partial<Parameters<typeof attemptCharge>[1]> = {}) =>
  attemptCharge(deps, { organizationId: orgA, subscriptionId: null, targetPlanCode: 'basic', amountMinor: 5000, currency: 'DOP', reason: 'renewal', description: 'x', idempotencyKey: 'k', paymentMethodRef: SIM_TOKENS.ok, ...over });

// A provider wrapper whose next charges fail on the network (but may still have been made at the real provider).
function flaky(inner: PaymentProvider, opts: { failNext: number; chargeAnyway?: boolean }): PaymentProvider {
  let left = opts.failNext;
  return {
    name: inner.name,
    async charge(i: ChargeInput) {
      if (left > 0) {
        left -= 1;
        if (opts.chargeAnyway) await inner.charge(i);
        throw new Error('timeout');
      }
      return inner.charge(i);
    },
    listCharges: (s) => inner.listCharges(s),
    verifyWebhook: (b, s) => inner.verifyWebhook(b, s),
    isValidToken: (r) => inner.isValidToken(r),
  };
}

describe('rules', () => {
  it('month-end anchors do not drift, over many months', () => {
    let d = new Date('2026-01-31T12:00:00Z');
    const seen: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      d = addInterval(d, 'month', 31);
      seen.push(d.toISOString().slice(0, 10));
    }
    expect(seen).toEqual(['2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
    expect(addInterval(new Date('2028-01-31T00:00:00Z'), 'month').toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(addInterval(new Date('2026-03-15T00:00:00Z'), 'year').toISOString()).toBe('2027-03-15T00:00:00.000Z');
  });
  it('prorates only upgrades, by time left', () => {
    const p = { periodStart: new Date('2026-01-01'), periodEnd: new Date('2026-01-31') };
    expect(prorateUpgrade({ ...p, oldPriceMinor: 1000, newPriceMinor: 2500, now: new Date('2026-01-16') })).toBe(750);
    expect(prorateUpgrade({ ...p, oldPriceMinor: 2500, newPriceMinor: 1000, now: new Date('2026-01-16') })).toBe(0);
    expect(prorateUpgrade({ ...p, oldPriceMinor: 1000, newPriceMinor: 2500, now: new Date('2026-02-10') })).toBe(0);
  });
  it('retries land 1, 3 and 7 days after the first failure, then stop', () => {
    const r1 = nextRetryAt(new Date('2026-01-01T00:00:00Z'), 1)!;
    const r2 = nextRetryAt(r1, 2)!;
    const r3 = nextRetryAt(r2, 3)!;
    expect([r1, r2, r3].map((d) => d.toISOString().slice(0, 10))).toEqual(['2026-01-02', '2026-01-04', '2026-01-08']);
    expect(nextRetryAt(r3, 4)).toBeNull();
  });
  it('limits warn at 80% and block past 100%; months follow the product time zone', () => {
    expect(limitStatus(10, 7)).toEqual({ allowed: true, limit: 10, used: 7, near: true });
    expect(limitStatus(10, 10).allowed).toBe(false);
    expect(limitStatus(undefined, 999).allowed).toBe(true);
    const lateNight = new Date('2026-04-01T02:00:00Z'); // still March 31 in Santo Domingo
    expect(monthKey(lateNight)).toBe('2026-04');
    expect(monthKey(lateNight, 'America/Santo_Domingo')).toBe('2026-03');
  });
});

describe('subscribe', () => {
  it('a trial plan starts trialing with no charge and is charged when the trial ends', async () => {
    expect((await join(orgA, 'trial')).status).toBe('trialing');
    expect(await charges()).toHaveLength(0);
    clock = addDays(T0, 14);
    expect((await runDue(deps)).renewed).toBe(1);
    expect((await sub(orgA)).status).toBe('active');
    expect(await charges()).toHaveLength(1);
  });
  it('a paid plan charges the first period, activates and issues invoice F-000001', async () => {
    const s = await subscribe(deps, { organizationId: orgA, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok, paymentMethodLabel: 'Visa •••• 4242' });
    expect(s.status).toBe('active');
    expect(s.currentPeriodEnd.toISOString()).toBe('2026-02-28T12:00:00.000Z');
    expect((await listInvoices(db, orgA))[0]).toMatchObject({ number: 'F-000001', amountMinor: 100_000, currency: 'DOP', status: 'issued' });
    expect((await listPayments(db, orgA))[0]!.subscriptionId).toBe(s.id);
  });
  it('a free plan activates without ever reaching the provider', async () => {
    expect((await join(orgA, 'free', null)).status).toBe('active');
    expect(await charges()).toHaveLength(0);
    clock = addDays(T0, 40);
    expect((await runDue(deps)).renewed).toBeGreaterThan(0);
    expect(await charges()).toHaveLength(0);
  });
  it('a declined card leaves an incomplete subscription with no access; a new card is a new attempt', async () => {
    await expect(join(orgA, 'basic', SIM_TOKENS.decline)).rejects.toMatchObject({ code: 'payment_failed' });
    expect((await sub(orgA)).status).toBe('incomplete');
    expect(await checkLimit(db, { organizationId: orgA, metric: 'members' })).toMatchObject({ limit: 1 }); // free plan, not basic
    expect((await join(orgA, 'basic', SIM_TOKENS.ok)).status).toBe('active');
    expect((await charges()).map((c) => c.status).sort()).toEqual(['failed', 'succeeded']);
  });
  it('two tabs at once, even with different plans, make one charge', async () => {
    const results = await Promise.allSettled([join(orgA, 'basic'), join(orgA, 'basic'), join(orgA, 'pro')]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await charges()).toHaveLength(1);
    expect(await listInvoices(db, orgA)).toHaveLength(1);
    const s = await sub(orgA);
    const [p] = await listPayments(db, orgA);
    expect(s.planCode).toBe(p!.targetPlanCode); // the plan is exactly what was paid for
  });
  it('a resend after a network timeout never charges twice, even if the provider did charge', async () => {
    const d = { ...deps, provider: flaky(provider, { failNext: 1, chargeAnyway: true }) };
    await expect(subscribe(d, { organizationId: orgA, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok })).rejects.toMatchObject({ code: 'payment_pending' });
    expect(await charges()).toHaveLength(1); // charged at the provider, unknown to us yet
    expect((await subscribe(d, { organizationId: orgA, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok })).status).toBe('active');
    expect(await charges()).toHaveLength(1);
  });
  it('an active subscription cannot be bought again; after canceling it can, without a second trial', async () => {
    await join(orgA, 'trial');
    await expect(join(orgA, 'basic')).rejects.toMatchObject({ code: 'already_subscribed' });
    await cancel(deps, { organizationId: orgA, atPeriodEnd: false });
    expect((await join(orgA, 'trial')).status).toBe('active');
    expect(await charges()).toHaveLength(1);
  });
  it('coming back after canceling is a new charge, never the old payment', async () => {
    await join(orgA, 'basic');
    await cancel(deps, { organizationId: orgA, atPeriodEnd: false });
    await join(orgA, 'basic');
    expect(await charges()).toHaveLength(2);
  });
  it('an unknown or retired plan cannot be bought', async () => {
    await expect(join(orgA, 'nope')).rejects.toBeInstanceOf(BillingError);
    await db.update(schema.billingPlans).set({ active: false }).where(eq(schema.billingPlans.code, 'pro'));
    await expect(join(orgA, 'pro')).rejects.toMatchObject({ code: 'plan_not_found' });
  });
});

describe('idempotency and provider failures', () => {
  it('a network error leaves the payment pending; the retry with the same key charges once', async () => {
    expect((await charge({ idempotencyKey: 'k1', paymentMethodRef: SIM_TOKENS.networkError })).status).toBe('pending');
    expect(await charges()).toHaveLength(0);
    expect((await charge({ idempotencyKey: 'k1' })).status).toBe('succeeded');
    expect((await charge({ idempotencyKey: 'k1' })).status).toBe('succeeded');
    expect(await charges()).toHaveLength(1);
    expect(await listInvoices(db, orgA)).toHaveLength(1);
  });
  it('a decided payment is never sent to the provider again', async () => {
    let calls = 0;
    const counting: PaymentProvider = { name: provider.name, charge: async (i) => (calls++, provider.charge(i)), listCharges: (s) => provider.listCharges(s), verifyWebhook: (b, s) => provider.verifyWebhook(b, s), isValidToken: (r) => provider.isValidToken(r) };
    const d = { ...deps, provider: counting };
    const req = { organizationId: orgA, subscriptionId: null, targetPlanCode: 'basic', amountMinor: 5000, currency: 'DOP', reason: 'renewal' as const, description: 'x', idempotencyKey: 'k2', paymentMethodRef: SIM_TOKENS.decline };
    await attemptCharge(d, req);
    await attemptCharge(d, { ...req, paymentMethodRef: SIM_TOKENS.ok });
    expect(calls).toBe(1);
  });
  it('a key cannot be reused for another amount, plan or organization', async () => {
    await charge({ idempotencyKey: 'shared', paymentMethodRef: SIM_TOKENS.networkError });
    await expect(charge({ idempotencyKey: 'shared', amountMinor: 250_000 })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(charge({ idempotencyKey: 'shared', targetPlanCode: 'pro' })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(charge({ idempotencyKey: 'shared', organizationId: orgB })).rejects.toMatchObject({ code: 'not_allowed' });
    expect(await charges()).toHaveLength(0);
  });
  it('a zero or fractional amount never reaches the provider', async () => {
    await expect(charge({ amountMinor: 0 })).rejects.toThrow(/positive whole amount/);
    await expect(charge({ amountMinor: 10.5 })).rejects.toThrow(/positive whole amount/);
  });
  it('the "payment" flow metric counts declines as limited, not as platform failures', async () => {
    await join(orgA, 'basic');
    await join(orgB, 'basic', SIM_TOKENS.decline).catch(() => null);
    await charge({ idempotencyKey: 'net', paymentMethodRef: SIM_TOKENS.networkError });
    const m = await db.select().from(schema.flowMetrics).where(eq(schema.flowMetrics.flow, 'payment'));
    expect(m.map((x) => x.outcome).sort()).toEqual(['failure', 'limited', 'success']);
  });
});

describe('renewals and failed payments', () => {
  it('renews at period end, keeps the anchor and notifies with the invoice number', async () => {
    await join(orgA, 'basic');
    for (const [now, end] of [['2026-02-28T12:00:00Z', '2026-03-31T12:00:00.000Z'], ['2026-03-31T12:00:00Z', '2026-04-30T12:00:00.000Z']] as const) {
      clock = new Date(now);
      expect(await runDue(deps)).toMatchObject({ renewed: 1 });
      expect((await sub(orgA)).currentPeriodEnd.toISOString()).toBe(end);
    }
    expect(notices.filter((n) => n.kind === 'payment_succeeded').map((n) => n.data.invoice)).toEqual(['F-000002', 'F-000003']);
  });
  it('two workers renewing at once charge once and advance once', async () => {
    await join(orgA, 'basic');
    clock = new Date('2026-02-28T12:00:00Z');
    await Promise.all([runDue(deps), runDue(deps)]);
    expect(await charges()).toHaveLength(2);
    expect((await sub(orgA)).currentPeriodEnd.toISOString()).toBe('2026-03-31T12:00:00.000Z');
    expect(notices.filter((n) => n.kind === 'payment_succeeded')).toHaveLength(1);
  });
  it('declined renewal → past_due, retries on days 1, 3 and 7, then canceled with notices', async () => {
    await join(orgA, 'basic');
    await setCard(orgA, SIM_TOKENS.insufficient);
    const due = new Date('2026-02-28T12:00:00Z');
    clock = due;
    await runDue(deps);
    expect(await sub(orgA)).toMatchObject({ status: 'past_due', failedAttempts: 1 });
    expect(notices.at(-1)).toMatchObject({ kind: 'payment_failed', data: { reason: 'insufficient_funds' } });
    for (const [day, attempts] of [[1, 2], [3, 3]] as const) {
      clock = addDays(due, day);
      await runDue(deps);
      expect(await sub(orgA), `day ${day}`).toMatchObject({ status: 'past_due', failedAttempts: attempts });
    }
    expect((await sub(orgA)).nextRetryAt!.toISOString()).toBe(addDays(due, 7).toISOString());
    clock = addDays(due, 7);
    await runDue(deps);
    expect((await sub(orgA)).status).toBe('canceled');
    expect(notices.at(-1)).toMatchObject({ kind: 'subscription_canceled', data: { reason: 'payment_failed' } });
    expect(await charges()).toHaveLength(5);
  });
  it('a retry that succeeds reactivates and keeps the billing anchor', async () => {
    await join(orgA, 'basic');
    await setCard(orgA, SIM_TOKENS.decline);
    clock = new Date('2026-02-28T12:00:00Z');
    await runDue(deps);
    await setCard(orgA, SIM_TOKENS.ok);
    clock = addDays(clock, 1);
    await runDue(deps);
    expect(await sub(orgA)).toMatchObject({ status: 'active', failedAttempts: 0, nextRetryAt: null });
    expect((await sub(orgA)).currentPeriodEnd.toISOString()).toBe('2026-03-31T12:00:00.000Z');
  });
  it('a provider outage during renewal charges nothing and renews on the next run', async () => {
    await join(orgA, 'basic');
    await setCard(orgA, SIM_TOKENS.networkError);
    clock = new Date('2026-02-28T12:00:00Z');
    expect(await runDue(deps)).toMatchObject({ pending: 1, renewed: 0 });
    expect((await sub(orgA)).status).toBe('active');
    await setCard(orgA, SIM_TOKENS.ok);
    expect(await runDue(deps)).toMatchObject({ renewed: 1 });
    expect(await charges()).toHaveLength(2);
  });
  it('no payment method at renewal counts as a failed payment', async () => {
    await join(orgA, 'basic');
    await db.update(schema.subscriptions).set({ paymentMethodRef: null }).where(eq(schema.subscriptions.organizationId, orgA));
    clock = new Date('2026-02-28T12:00:00Z');
    await runDue(deps);
    expect(await sub(orgA)).toMatchObject({ status: 'past_due' });
    expect(notices.at(-1)).toMatchObject({ kind: 'payment_failed', data: { reason: 'no_payment_method' } });
  });
  it('a retired plan keeps renewing for its subscribers, and one broken subscription does not stop the batch', async () => {
    await join(orgA, 'pro');
    await join(orgB, 'basic');
    await db.update(schema.billingPlans).set({ active: false }).where(eq(schema.billingPlans.code, 'pro'));
    const [c] = await db.insert(schema.organizations).values({ name: 'Rota' }).returning();
    await db.insert(schema.billingPlans).values({ code: 'gone', name: 'Borrado', priceMinor: 1, currency: 'DOP' });
    await db.insert(schema.subscriptions).values({ organizationId: c!.id, planCode: 'gone', status: 'active', currentPeriodStart: T0, currentPeriodEnd: T0, provider: 'simulated', paymentMethodRef: SIM_TOKENS.ok });
    await db.execute(sql`alter table subscription drop constraint "subscription_planCode_billing_plan_code_fk"`);
    await db.delete(schema.billingPlans).where(eq(schema.billingPlans.code, 'gone'));
    clock = new Date('2026-02-28T12:00:00Z');
    expect(await runDue(deps)).toMatchObject({ renewed: 2, errors: 1 });
    expect((await sub(orgA)).planCode).toBe('pro');
  });
  it('trial ending notice is sent once, 3 days before', async () => {
    await join(orgA, 'trial');
    clock = addDays(T0, 10);
    await runDue(deps);
    expect(notices.filter((n) => n.kind === 'trial_ending')).toHaveLength(0);
    clock = addDays(T0, 11);
    await runDue(deps);
    await runDue(deps);
    expect(notices.filter((n) => n.kind === 'trial_ending')).toHaveLength(1);
  });
  it('a cancellation during the renewal is never undone; the charge is flagged for a refund', async () => {
    await join(orgA, 'basic');
    clock = new Date('2026-02-28T12:00:00Z');
    const racing: PaymentProvider = {
      name: provider.name,
      async charge(i) {
        const r = await provider.charge(i);
        await db.update(schema.subscriptions).set({ status: 'canceled', canceledAt: clock }).where(eq(schema.subscriptions.organizationId, orgA)); // the customer cancels meanwhile
        return r;
      },
      listCharges: (s) => provider.listCharges(s),
      verifyWebhook: (b, s) => provider.verifyWebhook(b, s),
      isValidToken: (r) => provider.isValidToken(r),
    };
    const r = await runDue({ ...deps, provider: racing });
    expect((await sub(orgA)).status).toBe('canceled');
    expect(r.refundNeeded).toHaveLength(1);
    expect(notices.some((n) => n.kind === 'payment_succeeded')).toBe(false);
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'billing.refund_needed'))).toHaveLength(1);
  });
});

describe('plan changes and cancellation', () => {
  it('upgrade mid-period charges the prorated difference and switches now', async () => {
    clock = new Date('2026-03-01T00:00:00Z');
    await join(orgA, 'basic');
    clock = new Date('2026-03-16T12:00:00Z'); // half of a 31-day period left
    expect(await changePlan(deps, { organizationId: orgA, planCode: 'pro' })).toMatchObject({ effective: 'now', chargedMinor: 75_000 });
    expect((await sub(orgA)).planCode).toBe('pro');
    expect(await changePlan(deps, { organizationId: orgA, planCode: 'pro' })).toMatchObject({ chargedMinor: 0 }); // already there
    expect(await charges()).toHaveLength(2);
  });
  it('a declined upgrade leaves the plan unchanged, and a retry with a new card is priced again', async () => {
    clock = new Date('2026-03-01T00:00:00Z');
    await join(orgA, 'basic');
    await setCard(orgA, SIM_TOKENS.decline);
    clock = new Date('2026-03-02T00:00:00Z');
    await expect(changePlan(deps, { organizationId: orgA, planCode: 'pro' })).rejects.toMatchObject({ code: 'payment_failed' });
    expect((await sub(orgA)).planCode).toBe('basic');
    await updatePaymentMethod(deps, { organizationId: orgA, paymentMethodRef: SIM_TOKENS.ok, paymentMethodLabel: 'Visa •••• 4242' });
    clock = new Date('2026-03-26T00:00:00Z');
    const r = await changePlan(deps, { organizationId: orgA, planCode: 'pro' });
    expect(r.chargedMinor).toBe(prorateUpgrade({ oldPriceMinor: 100_000, newPriceMinor: 250_000, periodStart: new Date('2026-03-01T00:00:00Z'), periodEnd: new Date('2026-04-01T00:00:00Z'), now: clock }));
    expect((await sub(orgA)).planCode).toBe('pro');
  });
  it('a pending upgrade is resolved with its own amount before anything else, never re-priced', async () => {
    clock = new Date('2026-03-01T00:00:00Z');
    await join(orgA, 'basic');
    clock = new Date('2026-03-02T00:00:00Z');
    const d = { ...deps, provider: flaky(provider, { failNext: 1, chargeAnyway: true }) };
    await expect(changePlan(d, { organizationId: orgA, planCode: 'pro' })).rejects.toMatchObject({ code: 'payment_pending' });
    const firstAmount = (await charges()).at(-1)!.amountMinor;
    clock = new Date('2026-03-25T00:00:00Z');
    await changePlan(d, { organizationId: orgA, planCode: 'pro' });
    const all = await charges();
    expect(all).toHaveLength(2); // first period + the one upgrade, never a second at another price
    expect(all.at(-1)!.amountMinor).toBe(firstAmount);
    expect((await sub(orgA)).planCode).toBe('pro');
  });
  it('an upgrade with the renewal due is refused (it would be free)', async () => {
    await join(orgA, 'basic');
    clock = new Date('2026-03-01T00:00:00Z'); // period ended Feb 28, not renewed yet
    await expect(changePlan(deps, { organizationId: orgA, planCode: 'pro' })).rejects.toMatchObject({ code: 'renewal_due' });
    expect((await sub(orgA)).planCode).toBe('basic');
  });
  it('downgrade waits for the renewal and is then charged at the new price; to free it stops charging', async () => {
    await join(orgA, 'pro');
    expect(await changePlan(deps, { organizationId: orgA, planCode: 'basic' })).toMatchObject({ effective: 'next_period', chargedMinor: 0 });
    expect(await sub(orgA)).toMatchObject({ planCode: 'pro', pendingPlanCode: 'basic' });
    clock = new Date('2026-02-28T12:00:00Z');
    await runDue(deps);
    expect(await sub(orgA)).toMatchObject({ planCode: 'basic', pendingPlanCode: null });
    expect((await listPayments(db, orgA))[0]!.amountMinor).toBe(100_000);
    await changePlan(deps, { organizationId: orgA, planCode: 'free' });
    clock = new Date('2026-03-31T12:00:00Z');
    expect(await runDue(deps)).toMatchObject({ renewed: 1, pending: 0 });
    expect(await sub(orgA)).toMatchObject({ planCode: 'free', status: 'active' });
    expect(await charges()).toHaveLength(2);
  });
  it('a plan in another currency or interval is applied at renewal, never prorated across currencies', async () => {
    await join(orgA, 'basic');
    expect(await changePlan(deps, { organizationId: orgA, planCode: 'usd' })).toMatchObject({ effective: 'next_period', chargedMinor: 0 });
  });
  it('cancel at period end keeps access until then; resume undoes it', async () => {
    await join(orgA, 'basic');
    await cancel(deps, { organizationId: orgA, atPeriodEnd: true });
    expect((await sub(orgA)).status).toBe('active');
    await resume(deps, { organizationId: orgA });
    await cancel(deps, { organizationId: orgA, atPeriodEnd: true });
    clock = new Date('2026-02-28T12:00:00Z');
    expect(await runDue(deps)).toMatchObject({ canceled: 1, renewed: 0 });
    expect((await sub(orgA)).status).toBe('canceled');
    expect(await charges()).toHaveLength(1);
  });
  it('every billing action is audited', async () => {
    await subscribe(deps, { organizationId: orgA, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok, actorUserId: 'u1' });
    clock = addDays(T0, 5);
    await changePlan(deps, { organizationId: orgA, planCode: 'pro', actorUserId: 'u1' });
    await cancel(deps, { organizationId: orgA, atPeriodEnd: true, actorUserId: 'u1' });
    const actions = (await db.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgA))).map((a) => a.action);
    expect(actions).toEqual(['billing.subscribe', 'billing.change_plan', 'billing.cancel']);
  });
});

describe('webhooks', () => {
  it('rejects a bad signature and processes the same event only once', async () => {
    await charge({ idempotencyKey: 'wh1', paymentMethodRef: SIM_TOKENS.networkError });
    const { body, signature } = provider.signedEvent({ id: 'evt_1', type: 'charge.succeeded', providerRef: 'simch_x', idempotencyKey: 'wh1' });
    expect(await handleWebhook(deps, body, '0'.repeat(64))).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(await handleWebhook(deps, body.replace('wh1', 'wh2'), signature)).toEqual({ ok: false, reason: 'invalid_signature' });
    expect(await handleWebhook(deps, body, signature)).toEqual({ ok: true });
    expect(await handleWebhook(deps, body, signature)).toEqual({ ok: true, duplicate: true });
    expect((await listPayments(db, orgA))[0]!.status).toBe('succeeded');
    expect(await listInvoices(db, orgA)).toHaveLength(1);
  });
  it('a webhook that fails to apply is not marked as seen, so the redelivery is processed', async () => {
    await charge({ idempotencyKey: 'wh-fail', paymentMethodRef: SIM_TOKENS.networkError });
    const { body, signature } = provider.signedEvent({ id: 'evt_f', type: 'charge.succeeded', providerRef: 'simch_y', idempotencyKey: 'wh-fail' });
    await db.execute(sql`alter table invoice add constraint invoice_block check (false) not valid`);
    await expect(handleWebhook(deps, body, signature)).rejects.toThrow();
    await db.execute(sql`alter table invoice drop constraint invoice_block`);
    expect(await handleWebhook(deps, body, signature)).toEqual({ ok: true });
    expect(await listInvoices(db, orgA)).toHaveLength(1);
  });
  it('a refund marks the payment and its invoice and is audited', async () => {
    await join(orgA, 'basic');
    const [p] = await listPayments(db, orgA);
    const { body, signature } = provider.signedEvent({ id: 'evt_r', type: 'charge.refunded', providerRef: p!.providerRef!, idempotencyKey: p!.idempotencyKey });
    expect(await handleWebhook(deps, body, signature)).toEqual({ ok: true });
    expect((await listPayments(db, orgA))[0]!.status).toBe('refunded');
    expect((await listInvoices(db, orgA))[0]!.status).toBe('refunded');
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'billing.refunded'))).toHaveLength(1);
  });
  it('a webhook for a payment we do not know is accepted and left for reconciliation', async () => {
    const body = JSON.stringify({ id: 'evt_9', type: 'charge.succeeded', providerRef: 'r', idempotencyKey: 'ghost' });
    expect(await handleWebhook(deps, body, signPayload(SECRET, body))).toEqual({ ok: true, reason: 'unknown_payment' });
  });
});

describe('reconciliation', () => {
  it('no differences, no mismatches', async () => {
    await join(orgA, 'basic');
    expect(await reconcile(deps, addDays(T0, -1))).toEqual([]);
  });
  it('reports charges missing on either side and amount differences', async () => {
    await join(orgA, 'basic');
    const s = await join(orgB, 'basic');
    await db.insert(schema.simulatedCharges).values({ ref: 'stray', idempotencyKey: 'not-ours', amountMinor: 999, currency: 'DOP', status: 'succeeded', createdAt: T0 });
    await db.update(schema.simulatedCharges).set({ amountMinor: 1 }).where(eq(schema.simulatedCharges.idempotencyKey, `subscribe:${s.id}:0`));
    await db.insert(schema.payments).values({ organizationId: orgA, amountMinor: 5, currency: 'DOP', status: 'succeeded', reason: 'renewal', description: 'x', idempotencyKey: 'only-ours', provider: 'simulated', createdAt: T0, settledAt: T0 });
    expect((await reconcile(deps, addDays(T0, -1))).map((m) => m.kind).sort()).toEqual(['amount', 'missing_at_provider', 'missing_in_db']);
  });
  it('flags payments stuck pending, and a late charge of an old pending payment is not "missing in db"', async () => {
    await charge({ idempotencyKey: 'stuck', paymentMethodRef: SIM_TOKENS.networkError });
    clock = addDays(T0, 3);
    expect((await reconcile(deps, addDays(clock, -1))).map((m) => m.kind)).toEqual(['pending_too_long']);
    await db.insert(schema.simulatedCharges).values({ ref: 'late', idempotencyKey: 'stuck', amountMinor: 5000, currency: 'DOP', status: 'succeeded', createdAt: clock });
    expect((await reconcile(deps, addDays(clock, -1))).map((m) => m.kind)).toEqual(['status']);
  });
});

describe('limits and isolation', () => {
  it('uses the plan of the subscription, the free plan without one, and counts per month', async () => {
    expect(await checkLimit(db, { organizationId: orgA, metric: 'members' })).toMatchObject({ allowed: true, limit: 1 });
    await join(orgA, 'basic');
    for (let i = 0; i < 160; i += 1) await recordUsage(db, { organizationId: orgA, metric: 'appointments_per_month', now: clock });
    expect(await checkLimit(db, { organizationId: orgA, metric: 'appointments_per_month', now: clock })).toMatchObject({ allowed: true, near: true, used: 160 });
    await recordUsage(db, { organizationId: orgA, metric: 'appointments_per_month', by: 40, now: clock });
    expect((await checkLimit(db, { organizationId: orgA, metric: 'appointments_per_month', now: clock })).allowed).toBe(false);
    expect((await checkLimit(db, { organizationId: orgA, metric: 'appointments_per_month', now: addDays(clock, 31) })).used).toBe(0);
    expect((await checkLimit(db, { organizationId: orgB, metric: 'appointments_per_month', now: clock })).used).toBe(0);
  });
  it('consumeUsage takes the last slot only once, even with requests at once', async () => {
    await join(orgA, 'basic'); // members: 3
    await recordUsage(db, { organizationId: orgA, metric: 'members', by: 2 });
    const results = await Promise.all([consumeUsage(db, { organizationId: orgA, metric: 'members' }), consumeUsage(db, { organizationId: orgA, metric: 'members' })]);
    expect(results.map((r) => r.allowed).sort()).toEqual([false, true]);
    const [row] = await db.select().from(schema.usageCounters).where(eq(schema.usageCounters.organizationId, orgA));
    expect(row!.value).toBe(3);
  });
  it('without a subscription and without a free plan, nothing is allowed', async () => {
    await db.delete(schema.billingPlans).where(eq(schema.billingPlans.code, 'free'));
    expect((await checkLimit(db, { organizationId: orgB, metric: 'members' })).allowed).toBe(false);
  });
  it('usage can only grow', async () => {
    await expect(recordUsage(db, { organizationId: orgA, metric: 'members', by: -5 })).rejects.toBeInstanceOf(BillingError);
    await expect(consumeUsage(db, { organizationId: orgA, metric: 'members', increment: 1.5 })).rejects.toBeInstanceOf(BillingError);
  });
  it('payments and invoices are always scoped to one organization', async () => {
    await join(orgA, 'basic');
    expect(await listInvoices(db, orgB)).toEqual([]);
    expect(await listPayments(db, orgB)).toEqual([]);
  });
  it.each([
    ['4111111111111111', 'Visa'],
    ['4111 1111 1111 1111', 'Visa'],
    [SIM_TOKENS.ok, '4111-1111-1111-1111'],
    [SIM_TOKENS.ok, 'Visa •••• 4242\nBcc: x'],
    ['tok with spaces', 'Visa'],
    ['4111.1111.1111.1111', 'Visa'],
    ['4111:1111:1111:1111', 'Visa'],
    ['4111_1111_1111_1111', 'Visa'],
    ['3fa85f64-5717-4562-b3fc-2c963f66afa6', 'Visa'],
    [SIM_TOKENS.ok, '4111/1111/1111/1111'],
    [SIM_TOKENS.ok, '4111·1111·1111·1111'],
    [SIM_TOKENS.ok, '４１１１１１１１１１１１１１１１'],
  ])('refuses anything that looks like a card number or is not a token: %s / %s', async (ref, label) => {
    await expect(subscribe(deps, { organizationId: orgA, planCode: 'basic', paymentMethodRef: ref, paymentMethodLabel: label })).rejects.toMatchObject({ code: 'not_allowed' });
    expect(JSON.stringify(await db.select().from(schema.auditLog))).not.toContain('1111');
  });
  it('no card number is ever stored: only the token and its label', async () => {
    await subscribe(deps, { organizationId: orgA, planCode: 'basic', paymentMethodRef: SIM_TOKENS.ok, paymentMethodLabel: 'Visa •••• 4242' });
    expect(JSON.stringify([await sub(orgA), await listPayments(db, orgA), await charges()])).not.toMatch(/\b\d{13,19}\b/);
  });
});

describe('dates written by the database itself', () => {
  it('renews a subscription whose period end has microseconds (regression: it charged but never advanced)', async () => {
    await join(orgA, 'basic');
    await db.execute(sql`update subscription set "currentPeriodEnd" = '2026-02-28 12:00:00.123456' where "organizationId" = ${orgA}`);
    clock = new Date('2026-03-01T00:00:00Z');
    expect(await runDue(deps)).toMatchObject({ renewed: 1 });
    expect(await runDue(deps)).toMatchObject({ renewed: 0 });
    expect(await charges()).toHaveLength(2);
  });
  it('a failed renewal with a microsecond period end still moves to past_due', async () => {
    await join(orgA, 'basic');
    await db.execute(sql`update subscription set "currentPeriodEnd" = '2026-02-28 12:00:00.987654', "paymentMethodRef" = 'sim_decline' where "organizationId" = ${orgA}`);
    clock = new Date('2026-03-01T00:00:00Z');
    await runDue(deps);
    expect((await sub(orgA)).status).toBe('past_due');
  });
});

// Helpers for "the answer arrived later" scenarios: a provider whose responses are lost but whose charges happen.
const lostAnswer = () => flaky(provider, { failNext: 1, chargeAnyway: true });
const confirmByWebhook = async (key: string, id: string) => {
  const [p] = await db.select().from(schema.payments).where(eq(schema.payments.idempotencyKey, key));
  const { body, signature } = provider.signedEvent({ id, type: 'charge.succeeded', providerRef: `ref-${id}`, idempotencyKey: key });
  expect(await handleWebhook(deps, body, signature)).toEqual({ ok: true });
  return p!;
};
const flagged = () => db.select().from(schema.payments).where(sql`"refundNeededAt" is not null`);

describe('second review round: payments confirmed later', () => {
  it('a pending renewal is resolved with its own amount even after a downgrade or a price change (never stuck)', async () => {
    await join(orgA, 'pro');
    clock = new Date('2026-02-28T12:00:00Z');
    expect(await runDue({ ...deps, provider: flaky(provider, { failNext: 1 }) })).toMatchObject({ pending: 1 });
    await changePlan(deps, { organizationId: orgA, planCode: 'basic' });
    await db.update(schema.billingPlans).set({ priceMinor: 300_000 }).where(eq(schema.billingPlans.code, 'pro'));
    expect(await runDue(deps)).toMatchObject({ renewed: 1, errors: 0 });
    const s = await sub(orgA);
    expect(s).toMatchObject({ planCode: 'pro', pendingPlanCode: 'basic' }); // paid pro for this period; basic next
    expect((await listPayments(db, orgA))[0]!.amountMinor).toBe(250_000);
  });
  it('an upgrade confirmed by webhook is applied, and later upgrades are not blocked', async () => {
    await db.insert(schema.billingPlans).values({ code: 'max', name: 'Max', priceMinor: 400_000, currency: 'DOP' });
    clock = new Date('2026-03-01T00:00:00Z');
    await join(orgA, 'basic');
    clock = new Date('2026-03-05T00:00:00Z');
    const s = await sub(orgA);
    await expect(changePlan({ ...deps, provider: lostAnswer() }, { organizationId: orgA, planCode: 'pro' })).rejects.toMatchObject({ code: 'payment_pending' });
    await confirmByWebhook(`upgrade:${s.id}:${s.upgradeAttempt}`, 'evt_up');
    expect((await sub(orgA)).planCode).toBe('pro');
    expect(await changePlan(deps, { organizationId: orgA, planCode: 'max' })).toMatchObject({ effective: 'now' });
    expect((await sub(orgA)).planCode).toBe('max');
    expect(await flagged()).toEqual([]);
  });
  it('a pending upgrade resolved after the renewal does not buy the new period; it is flagged for a refund', async () => {
    clock = new Date('2026-03-01T00:00:00Z');
    await join(orgA, 'basic');
    clock = new Date('2026-03-30T00:00:00Z');
    const s = await sub(orgA);
    await expect(changePlan({ ...deps, provider: flaky(provider, { failNext: 1 }) }, { organizationId: orgA, planCode: 'pro' })).rejects.toMatchObject({ code: 'payment_pending' });
    clock = new Date('2026-04-01T00:00:00Z');
    await runDue(deps); // renews basic for April
    const [up] = await db.select().from(schema.payments).where(eq(schema.payments.idempotencyKey, `upgrade:${s.id}:${s.upgradeAttempt}`));
    await changePlan(deps, { organizationId: orgA, planCode: 'basic' }).catch(() => null); // any later action resolves it
    expect((await sub(orgA)).planCode).toBe('basic');
    const f = await flagged();
    expect(f.map((p) => p.id)).toContain(up!.id);
    expect((await reconcile(deps, addDays(clock, -2))).map((m) => m.kind)).toContain('refund_needed');
  });
  it('a first charge confirmed by webhook activates the subscription', async () => {
    await expect(subscribe({ ...deps, provider: lostAnswer() }, { organizationId: orgA, planCode: 'pro', paymentMethodRef: SIM_TOKENS.ok })).rejects.toMatchObject({ code: 'payment_pending' });
    const s = await sub(orgA);
    expect(s.status).toBe('incomplete');
    await confirmByWebhook(`subscribe:${s.id}:${s.chargeAttempt}`, 'evt_first');
    expect(await sub(orgA)).toMatchObject({ status: 'active', planCode: 'pro' });
  });
  it('a first charge still pending is settled before switching to the free plan: no orphan payment', async () => {
    await expect(subscribe({ ...deps, provider: lostAnswer() }, { organizationId: orgA, planCode: 'pro', paymentMethodRef: SIM_TOKENS.ok })).rejects.toMatchObject({ code: 'payment_pending' });
    const s = await subscribe(deps, { organizationId: orgA, planCode: 'free', paymentMethodRef: null });
    expect(s).toMatchObject({ status: 'active', planCode: 'pro' }); // the paid charge was applied first
    expect(await charges()).toHaveLength(1);
    expect(await flagged()).toEqual([]);
  });
  it('"cancel at period end" during the renewal: not renewed, canceled, and the charge flagged for a refund', async () => {
    await join(orgA, 'basic');
    clock = new Date('2026-02-28T12:00:00Z');
    const racing: PaymentProvider = {
      name: provider.name,
      async charge(i) {
        const r = await provider.charge(i);
        await db.update(schema.subscriptions).set({ cancelAtPeriodEnd: true }).where(eq(schema.subscriptions.organizationId, orgA));
        return r;
      },
      listCharges: (s) => provider.listCharges(s),
      verifyWebhook: (b, s) => provider.verifyWebhook(b, s),
      isValidToken: (r) => provider.isValidToken(r),
    };
    const r = await runDue({ ...deps, provider: racing });
    expect(r.refundNeeded).toHaveLength(1);
    expect((await sub(orgA)).status).toBe('canceled');
    expect(notices.some((n) => n.kind === 'payment_succeeded')).toBe(false);
  });
  it('canceling during an upgrade: charge flagged for a refund, plan unchanged, no "you are on Pro" notice', async () => {
    clock = new Date('2026-03-01T00:00:00Z');
    await join(orgA, 'basic');
    clock = new Date('2026-03-05T00:00:00Z');
    const racing: PaymentProvider = {
      name: provider.name,
      async charge(i) {
        const r = await provider.charge(i);
        await db.update(schema.subscriptions).set({ status: 'canceled', canceledAt: clock }).where(eq(schema.subscriptions.organizationId, orgA));
        return r;
      },
      listCharges: (s) => provider.listCharges(s),
      verifyWebhook: (b, s) => provider.verifyWebhook(b, s),
      isValidToken: (r) => provider.isValidToken(r),
    };
    await expect(changePlan({ ...deps, provider: racing }, { organizationId: orgA, planCode: 'pro' })).rejects.toMatchObject({ code: 'not_applied' });
    expect((await sub(orgA)).planCode).toBe('basic');
    expect(await flagged()).toHaveLength(1);
    expect(notices.some((n) => n.kind === 'plan_changed')).toBe(false);
  });
  it('applying the same payment twice is a no-op', async () => {
    await join(orgA, 'basic');
    const [p] = await listPayments(db, orgA);
    expect(await applyPayment(deps, p!)).toBe('already');
    expect(await flagged()).toEqual([]);
  });
});

describe('second audit round', () => {
  it('a trial without a payment method ends at the end of the trial, with no extra week', async () => {
    await join(orgA, 'trial', null);
    clock = addDays(T0, 14);
    await runDue(deps);
    expect((await sub(orgA)).status).toBe('canceled');
    expect(notices.at(-1)).toMatchObject({ kind: 'subscription_canceled', data: { reason: 'trial_ended' } });
  });
  it('a webhook that keeps failing leaves a trace in the audit log', async () => {
    await charge({ idempotencyKey: 'wh-trace', paymentMethodRef: SIM_TOKENS.networkError });
    const { body, signature } = provider.signedEvent({ id: 'evt_t', type: 'charge.succeeded', providerRef: 'x', idempotencyKey: 'wh-trace' });
    await db.execute(sql`alter table invoice add constraint invoice_block check (false) not valid`);
    await expect(handleWebhook(deps, body, signature)).rejects.toThrow();
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, 'billing.webhook_error'))).toHaveLength(1);
  });
  it('metric names are plain identifiers and increments are bounded', async () => {
    for (const metric of ['__proto__', 'constructor', 'Members', 'a b', '']) await expect(checkLimit(db, { organizationId: orgA, metric })).rejects.toBeInstanceOf(BillingError);
    await expect(checkLimit(db, { organizationId: orgA, metric: 'members', increment: -1 })).rejects.toBeInstanceOf(BillingError);
    await expect(recordUsage(db, { organizationId: orgA, metric: 'members', by: 2 ** 31 })).rejects.toBeInstanceOf(BillingError);
  });
});
