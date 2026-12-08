// Billing service: subscriptions, charges, invoices, webhooks, reconciliation and plan limits.
// Every charge goes through attemptCharge with an idempotency key, so retries, double clicks and concurrent
// workers can never charge twice. Every query is scoped to one organization.
import { billingEvents, billingPlans, flowMetrics, invoices, payments, recordAudit, subscriptions, usageCounters, type AnyPgDb } from '@factory/db';
import { and, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { PaymentProvider } from './provider';
import { addDays, addInterval, invoiceNumber, limitStatus, monthKey, nextRetryAt, prorateUpgrade, TRIAL_NOTICE_DAYS, type LimitStatus } from './rules';

export type Plan = typeof billingPlans.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
export type Payment = typeof payments.$inferSelect;

export type NoticeKind = 'payment_succeeded' | 'payment_failed' | 'trial_ending' | 'subscription_canceled' | 'plan_changed';
export type Notice = { organizationId: string; kind: NoticeKind; data: Record<string, string | number | null> };

export type BillingDeps = {
  db: AnyPgDb;
  provider: PaymentProvider;
  // Customer notices (email): implemented by the jobs layer, which knows who to write to.
  notify: (notice: Notice) => Promise<void>;
  now?: () => Date;
};

export class BillingError extends Error {
  constructor(public readonly code: 'plan_not_found' | 'already_subscribed' | 'no_subscription' | 'payment_failed' | 'payment_pending' | 'not_allowed', message: string) {
    super(message);
  }
}

const now = (d: BillingDeps) => (d.now ? d.now() : new Date());

async function getPlan(db: AnyPgDb, code: string): Promise<Plan> {
  const [plan] = await db.select().from(billingPlans).where(and(eq(billingPlans.code, code), eq(billingPlans.active, true)));
  if (!plan) throw new BillingError('plan_not_found', `plan ${code} not found or inactive`);
  return plan;
}

export async function getSubscription(db: AnyPgDb, organizationId: string): Promise<Subscription | null> {
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, organizationId));
  return sub ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Charges

type ChargeRequest = {
  organizationId: string;
  subscriptionId: string | null;
  amountMinor: number;
  currency: string;
  reason: 'first_period' | 'renewal' | 'retry' | 'upgrade';
  description: string;
  idempotencyKey: string;
  paymentMethodRef: string | null;
  periodStart?: Date;
  periodEnd?: Date;
};

export type ChargeOutcome = { status: 'succeeded' | 'failed' | 'pending'; payment: Payment; invoiceNumber: string | null; failureCode: string | null };

async function invoiceFor(db: AnyPgDb, paymentId: string): Promise<string | null> {
  const [inv] = await db.select({ number: invoices.number }).from(invoices).where(eq(invoices.paymentId, paymentId));
  return inv?.number ?? null;
}

// Marks a pending payment as settled (only once) and issues its invoice on success. Safe to call twice.
async function settle(db: AnyPgDb, payment: Payment, result: { status: 'succeeded' | 'failed' | 'refunded'; providerRef?: string; failureCode?: string | null }, at: Date): Promise<Payment> {
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(payments)
      .set({ status: result.status, providerRef: result.providerRef ?? payment.providerRef, failureCode: result.failureCode ?? null, settledAt: at })
      .where(and(eq(payments.id, payment.id), result.status === 'refunded' ? eq(payments.status, 'succeeded') : eq(payments.status, 'pending')))
      .returning();
    const current = updated ?? (await tx.select().from(payments).where(eq(payments.id, payment.id)))[0]!;
    if (current.status === 'succeeded') {
      const [inv] = await tx
        .insert(invoices)
        .values({ number: `tmp-${current.id}`, organizationId: current.organizationId, paymentId: current.id, amountMinor: current.amountMinor, currency: current.currency, description: current.description, periodStart: current.periodStart, periodEnd: current.periodEnd, issuedAt: at })
        .onConflictDoNothing({ target: invoices.paymentId })
        .returning({ seq: invoices.seq });
      if (inv) await tx.update(invoices).set({ number: invoiceNumber(inv.seq) }).where(eq(invoices.seq, inv.seq));
    }
    return current;
  });
}

async function metric(db: AnyPgDb, outcome: 'success' | 'failure', startedAt: number) {
  await db.insert(flowMetrics).values({ flow: 'pago', outcome, durationMs: Math.max(0, Date.now() - startedAt) });
}

export async function attemptCharge(deps: BillingDeps, req: ChargeRequest): Promise<ChargeOutcome> {
  const { db, provider } = deps;
  const at = now(deps);
  const started = Date.now();
  const inserted = await db
    .insert(payments)
    .values({
      organizationId: req.organizationId,
      subscriptionId: req.subscriptionId,
      amountMinor: req.amountMinor,
      currency: req.currency,
      reason: req.reason,
      description: req.description,
      idempotencyKey: req.idempotencyKey,
      provider: provider.name,
      periodStart: req.periodStart ?? null,
      periodEnd: req.periodEnd ?? null,
      createdAt: at,
    })
    .onConflictDoNothing({ target: payments.idempotencyKey })
    .returning();
  let payment = inserted[0] ?? (await db.select().from(payments).where(eq(payments.idempotencyKey, req.idempotencyKey)))[0]!;
  if (payment.organizationId !== req.organizationId) throw new BillingError('not_allowed', 'idempotency key belongs to another organization');
  // Already decided (an earlier attempt, a webhook or another worker): never ask the provider again.
  if (payment.status !== 'pending') return { status: payment.status === 'succeeded' ? 'succeeded' : 'failed', payment, invoiceNumber: await invoiceFor(db, payment.id), failureCode: payment.failureCode };

  if (!req.paymentMethodRef) {
    payment = await settle(db, payment, { status: 'failed', failureCode: 'no_payment_method' }, at);
    await metric(db, 'failure', started);
    return { status: 'failed', payment, invoiceNumber: null, failureCode: 'no_payment_method' };
  }
  let result;
  try {
    result = await provider.charge({ idempotencyKey: req.idempotencyKey, amountMinor: payment.amountMinor, currency: payment.currency, paymentMethodRef: req.paymentMethodRef, description: payment.description });
  } catch {
    // Network or provider error: the payment stays pending and the next attempt reuses the same key.
    await metric(db, 'failure', started);
    return { status: 'pending', payment, invoiceNumber: null, failureCode: null };
  }
  payment = await settle(db, payment, { status: result.status, providerRef: result.providerRef, failureCode: result.failureCode ?? null }, at);
  await metric(db, payment.status === 'succeeded' ? 'success' : 'failure', started);
  return { status: payment.status === 'succeeded' ? 'succeeded' : 'failed', payment, invoiceNumber: await invoiceFor(db, payment.id), failureCode: payment.failureCode };
}

// ---------------------------------------------------------------------------------------------------------------
// Subscribe, change plan, cancel

export async function subscribe(
  deps: BillingDeps,
  input: { organizationId: string; planCode: string; paymentMethodRef: string | null; paymentMethodLabel?: string | null; requestKey: string; actorUserId?: string },
): Promise<Subscription> {
  const { db } = deps;
  const at = now(deps);
  const plan = await getPlan(db, input.planCode);
  const existing = await getSubscription(db, input.organizationId);
  if (existing && existing.status !== 'canceled') throw new BillingError('already_subscribed', 'the organization already has a subscription');

  const base = { planCode: plan.code, pendingPlanCode: null, cancelAtPeriodEnd: false, canceledAt: null, provider: deps.provider.name, paymentMethodRef: input.paymentMethodRef, paymentMethodLabel: input.paymentMethodLabel ?? null, failedAttempts: 0, nextRetryAt: null, trialNoticeSentAt: null, updatedAt: at };
  let values: typeof base & { status: Subscription['status']; currentPeriodStart: Date; currentPeriodEnd: Date; trialEndsAt: Date | null };
  let paymentId: string | null = null;
  if (plan.trialDays > 0 && !existing) {
    // Free trial, once per organization: nothing is charged until it ends.
    const end = addDays(at, plan.trialDays);
    values = { ...base, status: 'trialing', currentPeriodStart: at, currentPeriodEnd: end, trialEndsAt: end };
  } else {
    const end = addInterval(at, plan.interval);
    const outcome = await attemptCharge(deps, { organizationId: input.organizationId, subscriptionId: existing?.id ?? null, amountMinor: plan.priceMinor, currency: plan.currency, reason: 'first_period', description: `${plan.name}: primer periodo`, idempotencyKey: `subscribe:${input.organizationId}:${input.requestKey}`, paymentMethodRef: input.paymentMethodRef, periodStart: at, periodEnd: end });
    if (outcome.status === 'pending') throw new BillingError('payment_pending', 'the payment provider did not answer; try again');
    if (outcome.status === 'failed') throw new BillingError('payment_failed', outcome.failureCode ?? 'payment failed');
    paymentId = outcome.payment.id;
    values = { ...base, status: 'active', currentPeriodStart: outcome.payment.periodStart ?? at, currentPeriodEnd: outcome.payment.periodEnd ?? end, trialEndsAt: null };
  }
  const [sub] = await db
    .insert(subscriptions)
    .values({ organizationId: input.organizationId, ...values, createdAt: at })
    .onConflictDoUpdate({ target: subscriptions.organizationId, set: values, setWhere: eq(subscriptions.status, 'canceled') })
    .returning();
  // A concurrent subscribe already created it (double click): return that one.
  const final = sub ?? (await getSubscription(db, input.organizationId))!;
  if (paymentId) await db.update(payments).set({ subscriptionId: final.id }).where(eq(payments.id, paymentId));
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.subscribe', targetType: 'subscription', targetId: final.id, metadata: { plan: plan.code, status: final.status } });
  return final;
}

export async function changePlan(deps: BillingDeps, input: { organizationId: string; planCode: string; actorUserId?: string }): Promise<{ subscription: Subscription; effective: 'now' | 'next_period'; chargedMinor: number }> {
  const { db } = deps;
  const at = now(deps);
  const sub = await getSubscription(db, input.organizationId);
  if (!sub || sub.status === 'canceled') throw new BillingError('no_subscription', 'no active subscription');
  const [oldPlan, newPlan] = [await getPlan(db, sub.planCode).catch(() => null), await getPlan(db, input.planCode)];
  const audit = (effective: string, charged: number) => recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.change_plan', targetType: 'subscription', targetId: sub.id, metadata: { from: sub.planCode, to: newPlan.code, effective, charged } });
  const switchNow = async (): Promise<Subscription> => {
    const [updated] = await db.update(subscriptions).set({ planCode: newPlan.code, pendingPlanCode: null, updatedAt: at }).where(eq(subscriptions.id, sub.id)).returning();
    return updated!;
  };
  const sameTerms = oldPlan && oldPlan.currency === newPlan.currency && oldPlan.interval === newPlan.interval;

  if (sub.status === 'trialing' && sameTerms) {
    const updated = await switchNow();
    await audit('now', 0);
    return { subscription: updated, effective: 'now', chargedMinor: 0 };
  }
  if (!sameTerms || newPlan.priceMinor <= (oldPlan?.priceMinor ?? 0)) {
    // Cheaper plan, or different currency or interval: applied at the next renewal, nothing charged or refunded now.
    const [updated] = await db.update(subscriptions).set({ pendingPlanCode: newPlan.code === sub.planCode ? null : newPlan.code, updatedAt: at }).where(eq(subscriptions.id, sub.id)).returning();
    await audit('next_period', 0);
    await deps.notify({ organizationId: input.organizationId, kind: 'plan_changed', data: { plan: newPlan.name, effective: 'next_period', periodEnd: sub.currentPeriodEnd.toISOString() } });
    return { subscription: updated!, effective: 'next_period', chargedMinor: 0 };
  }
  if (sub.status === 'past_due') throw new BillingError('not_allowed', 'pay the pending balance before upgrading');
  const amount = prorateUpgrade({ oldPriceMinor: oldPlan!.priceMinor, newPriceMinor: newPlan.priceMinor, periodStart: sub.currentPeriodStart, periodEnd: sub.currentPeriodEnd, now: at });
  if (amount > 0) {
    const outcome = await attemptCharge(deps, { organizationId: input.organizationId, subscriptionId: sub.id, amountMinor: amount, currency: newPlan.currency, reason: 'upgrade', description: `Cambio a ${newPlan.name} (prorrateado)`, idempotencyKey: `upgrade:${sub.id}:${newPlan.code}:${sub.currentPeriodStart.toISOString()}`, paymentMethodRef: sub.paymentMethodRef, periodStart: at, periodEnd: sub.currentPeriodEnd });
    if (outcome.status === 'pending') throw new BillingError('payment_pending', 'the payment provider did not answer; try again');
    if (outcome.status === 'failed') throw new BillingError('payment_failed', outcome.failureCode ?? 'payment failed');
  }
  const updated = await switchNow();
  await audit('now', amount);
  await deps.notify({ organizationId: input.organizationId, kind: 'plan_changed', data: { plan: newPlan.name, effective: 'now', charged: amount, currency: newPlan.currency } });
  return { subscription: updated, effective: 'now', chargedMinor: amount };
}

export async function cancel(deps: BillingDeps, input: { organizationId: string; atPeriodEnd: boolean; actorUserId?: string }): Promise<Subscription> {
  const { db } = deps;
  const at = now(deps);
  const sub = await getSubscription(db, input.organizationId);
  if (!sub || sub.status === 'canceled') throw new BillingError('no_subscription', 'no active subscription');
  const set = input.atPeriodEnd ? { cancelAtPeriodEnd: true, updatedAt: at } : { status: 'canceled' as const, canceledAt: at, nextRetryAt: null, updatedAt: at };
  const [updated] = await db.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id)).returning();
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.cancel', targetType: 'subscription', targetId: sub.id, metadata: { atPeriodEnd: input.atPeriodEnd } });
  if (!input.atPeriodEnd) await deps.notify({ organizationId: input.organizationId, kind: 'subscription_canceled', data: { reason: 'customer' } });
  return updated!;
}

export async function resume(deps: BillingDeps, input: { organizationId: string; actorUserId?: string }): Promise<Subscription> {
  const { db } = deps;
  const sub = await getSubscription(db, input.organizationId);
  if (!sub || sub.status === 'canceled') throw new BillingError('no_subscription', 'no active subscription');
  const [updated] = await db.update(subscriptions).set({ cancelAtPeriodEnd: false, updatedAt: now(deps) }).where(eq(subscriptions.id, sub.id)).returning();
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.resume', targetType: 'subscription', targetId: sub.id });
  return updated!;
}

export async function updatePaymentMethod(deps: BillingDeps, input: { organizationId: string; paymentMethodRef: string; paymentMethodLabel: string; actorUserId?: string }): Promise<Subscription> {
  const { db } = deps;
  const sub = await getSubscription(db, input.organizationId);
  if (!sub) throw new BillingError('no_subscription', 'no subscription');
  const [updated] = await db.update(subscriptions).set({ paymentMethodRef: input.paymentMethodRef, paymentMethodLabel: input.paymentMethodLabel, updatedAt: now(deps) }).where(eq(subscriptions.id, sub.id)).returning();
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.payment_method', targetType: 'subscription', targetId: sub.id, metadata: { label: input.paymentMethodLabel } });
  return updated!;
}

// ---------------------------------------------------------------------------------------------------------------
// Renewals, retries and trial notices (run by a background job)

// PostgreSQL keeps microseconds and JavaScript dates only milliseconds: compare the period at millisecond precision,
// or a period end written by the database itself (now(), a migration, a manual fix) would never match.
const samePeriod = (sub: Subscription) => sql`date_trunc('milliseconds', ${subscriptions.currentPeriodEnd}) = ${sub.currentPeriodEnd.toISOString()}::timestamp`;

async function advance(deps: BillingDeps, sub: Subscription, plan: Plan, at: Date): Promise<boolean> {
  // Guarded by the period it renews: a second worker renewing the same subscription changes nothing.
  const start = sub.currentPeriodEnd;
  const rows = await deps.db
    .update(subscriptions)
    .set({ status: 'active', planCode: plan.code, pendingPlanCode: null, currentPeriodStart: start, currentPeriodEnd: addInterval(start, plan.interval), failedAttempts: 0, nextRetryAt: null, updatedAt: at })
    .where(and(eq(subscriptions.id, sub.id), samePeriod(sub)))
    .returning({ id: subscriptions.id });
  return rows.length > 0;
}

async function endSubscription(deps: BillingDeps, sub: Subscription, reason: 'customer' | 'payment_failed', at: Date) {
  const rows = await deps.db.update(subscriptions).set({ status: 'canceled', canceledAt: at, nextRetryAt: null, updatedAt: at }).where(and(eq(subscriptions.id, sub.id), samePeriod(sub))).returning({ id: subscriptions.id });
  if (rows.length === 0) return;
  await recordAudit(deps.db, { organizationId: sub.organizationId, action: 'billing.canceled', targetType: 'subscription', targetId: sub.id, metadata: { reason } });
  await deps.notify({ organizationId: sub.organizationId, kind: 'subscription_canceled', data: { reason } });
}

export type DueSummary = { renewed: number; failed: number; canceled: number; pending: number; trialNotices: number };

export async function runDue(deps: BillingDeps): Promise<DueSummary> {
  const { db } = deps;
  const at = now(deps);
  const summary: DueSummary = { renewed: 0, failed: 0, canceled: 0, pending: 0, trialNotices: 0 };

  const due = await db.select().from(subscriptions).where(and(inArray(subscriptions.status, ['active', 'trialing']), lte(subscriptions.currentPeriodEnd, at)));
  const retries = await db.select().from(subscriptions).where(and(eq(subscriptions.status, 'past_due'), lte(subscriptions.nextRetryAt, at)));

  for (const sub of [...due, ...retries]) {
    if (sub.cancelAtPeriodEnd) {
      await endSubscription(deps, sub, 'customer', at);
      summary.canceled += 1;
      continue;
    }
    const plan = await getPlan(db, sub.pendingPlanCode ?? sub.planCode);
    const isRetry = sub.status === 'past_due';
    const outcome = await attemptCharge(deps, {
      organizationId: sub.organizationId,
      subscriptionId: sub.id,
      amountMinor: plan.priceMinor,
      currency: plan.currency,
      reason: isRetry ? 'retry' : 'renewal',
      description: `${plan.name}: renovación`,
      // One key per period and attempt: the same renewal is never charged twice, a new retry is a new attempt.
      idempotencyKey: isRetry ? `retry:${sub.id}:${sub.currentPeriodEnd.toISOString()}:${sub.failedAttempts}` : `renew:${sub.id}:${sub.currentPeriodEnd.toISOString()}`,
      paymentMethodRef: sub.paymentMethodRef,
      periodStart: sub.currentPeriodEnd,
      periodEnd: addInterval(sub.currentPeriodEnd, plan.interval),
    });
    if (outcome.status === 'pending') {
      summary.pending += 1;
      continue;
    }
    if (outcome.status === 'succeeded') {
      if (await advance(deps, sub, plan, at)) {
        summary.renewed += 1;
        await deps.notify({ organizationId: sub.organizationId, kind: 'payment_succeeded', data: { invoice: outcome.invoiceNumber, amount: outcome.payment.amountMinor, currency: outcome.payment.currency, plan: plan.name } });
      }
      continue;
    }
    const attempts = sub.failedAttempts + 1;
    const next = nextRetryAt(at, attempts);
    if (!next) {
      await endSubscription(deps, sub, 'payment_failed', at);
      summary.canceled += 1;
      continue;
    }
    const rows = await db
      .update(subscriptions)
      .set({ status: 'past_due', failedAttempts: attempts, nextRetryAt: next, updatedAt: at })
      .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.failedAttempts, sub.failedAttempts), samePeriod(sub)))
      .returning({ id: subscriptions.id });
    if (rows.length > 0) {
      summary.failed += 1;
      await deps.notify({ organizationId: sub.organizationId, kind: 'payment_failed', data: { reason: outcome.failureCode, nextRetry: next.toISOString(), amount: plan.priceMinor, currency: plan.currency } });
    }
  }

  // Trial ending soon: one notice, TRIAL_NOTICE_DAYS before.
  const ending = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.status, 'trialing'), isNull(subscriptions.trialNoticeSentAt), lte(subscriptions.trialEndsAt, addDays(at, TRIAL_NOTICE_DAYS)), gte(subscriptions.trialEndsAt, at)));
  for (const sub of ending) {
    const rows = await db.update(subscriptions).set({ trialNoticeSentAt: at }).where(and(eq(subscriptions.id, sub.id), isNull(subscriptions.trialNoticeSentAt))).returning({ id: subscriptions.id });
    if (rows.length === 0) continue;
    summary.trialNotices += 1;
    await deps.notify({ organizationId: sub.organizationId, kind: 'trial_ending', data: { trialEndsAt: sub.trialEndsAt!.toISOString(), hasPaymentMethod: sub.paymentMethodRef ? 1 : 0 } });
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------------------------
// Webhooks and reconciliation

export type WebhookResult = { ok: boolean; duplicate?: boolean; reason?: 'invalid_signature' | 'unknown_payment' };

export async function handleWebhook(deps: BillingDeps, rawBody: string, signature: string): Promise<WebhookResult> {
  const event = deps.provider.verifyWebhook(rawBody, signature);
  if (!event) return { ok: false, reason: 'invalid_signature' };
  const fresh = await deps.db.insert(billingEvents).values({ provider: deps.provider.name, eventId: event.id, type: event.type }).onConflictDoNothing().returning();
  if (fresh.length === 0) return { ok: true, duplicate: true };
  const [payment] = await deps.db.select().from(payments).where(and(eq(payments.idempotencyKey, event.idempotencyKey), eq(payments.provider, deps.provider.name)));
  if (!payment) return { ok: true, reason: 'unknown_payment' }; // reconciliation reports it
  const status = event.type === 'charge.succeeded' ? 'succeeded' : event.type === 'charge.failed' ? 'failed' : 'refunded';
  await settle(deps.db, payment, { status, providerRef: event.providerRef }, now(deps));
  return { ok: true };
}

export type Mismatch = { kind: 'missing_in_db' | 'missing_at_provider' | 'amount' | 'status'; idempotencyKey: string; detail: string };

// Daily: what the provider charged must match our payments, one by one. Any difference is reported for an alert.
export async function reconcile(deps: BillingDeps, since: Date): Promise<Mismatch[]> {
  const theirs = await deps.provider.listCharges(since);
  const ours = await deps.db.select().from(payments).where(and(eq(payments.provider, deps.provider.name), gte(payments.createdAt, addDays(since, -1))));
  const byKey = new Map(ours.map((p) => [p.idempotencyKey, p]));
  const out: Mismatch[] = [];
  const seen = new Set<string>();
  for (const c of theirs) {
    seen.add(c.idempotencyKey);
    const p = byKey.get(c.idempotencyKey);
    if (!p) out.push({ kind: 'missing_in_db', idempotencyKey: c.idempotencyKey, detail: `${c.providerRef} ${c.status} ${c.amountMinor} ${c.currency}` });
    else if (p.amountMinor !== c.amountMinor || p.currency !== c.currency) out.push({ kind: 'amount', idempotencyKey: c.idempotencyKey, detail: `nuestro ${p.amountMinor} ${p.currency}, proveedor ${c.amountMinor} ${c.currency}` });
    else if (p.status !== c.status && !(p.status === 'refunded' && c.status === 'succeeded')) out.push({ kind: 'status', idempotencyKey: c.idempotencyKey, detail: `nuestro ${p.status}, proveedor ${c.status}` });
  }
  for (const p of ours) {
    if (p.createdAt >= since && p.status === 'succeeded' && !seen.has(p.idempotencyKey)) out.push({ kind: 'missing_at_provider', idempotencyKey: p.idempotencyKey, detail: `${p.amountMinor} ${p.currency}` });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Plan limits (always checked on the server) and organization-scoped reads

const FREE_PLAN = 'free';
const periodFor = (metric: string, at: Date) => (metric.endsWith('_per_month') ? monthKey(at) : 'total');

export async function planFor(db: AnyPgDb, organizationId: string): Promise<Plan | null> {
  const sub = await getSubscription(db, organizationId);
  if (sub && sub.status !== 'canceled') return getPlan(db, sub.planCode).catch(() => null);
  return getPlan(db, FREE_PLAN).catch(() => null);
}

export async function checkLimit(db: AnyPgDb, input: { organizationId: string; metric: string; increment?: number; now?: Date }): Promise<LimitStatus> {
  const plan = await planFor(db, input.organizationId);
  if (!plan) return { allowed: false, limit: 0, used: 0, near: false }; // no subscription and no free plan
  const [row] = await db.select({ value: usageCounters.value }).from(usageCounters).where(and(eq(usageCounters.organizationId, input.organizationId), eq(usageCounters.metric, input.metric), eq(usageCounters.period, periodFor(input.metric, input.now ?? new Date()))));
  return limitStatus(plan.limits[input.metric], row?.value ?? 0, input.increment ?? 1);
}

export async function recordUsage(db: AnyPgDb, input: { organizationId: string; metric: string; by?: number; now?: Date }): Promise<void> {
  const by = input.by ?? 1;
  await db
    .insert(usageCounters)
    .values({ organizationId: input.organizationId, metric: input.metric, period: periodFor(input.metric, input.now ?? new Date()), value: by })
    .onConflictDoUpdate({ target: [usageCounters.organizationId, usageCounters.metric, usageCounters.period], set: { value: sql`${usageCounters.value} + ${by}` } });
}

export async function listInvoices(db: AnyPgDb, organizationId: string, limit = 50) {
  return db.select().from(invoices).where(eq(invoices.organizationId, organizationId)).orderBy(desc(invoices.seq)).limit(Math.min(limit, 200));
}

export async function listPayments(db: AnyPgDb, organizationId: string, limit = 50) {
  return db.select().from(payments).where(eq(payments.organizationId, organizationId)).orderBy(desc(payments.createdAt)).limit(Math.min(limit, 200));
}
