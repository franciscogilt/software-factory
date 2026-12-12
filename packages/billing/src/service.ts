// Billing service: subscriptions, charges, invoices, webhooks, reconciliation and plan limits.
//
// Money rules this file keeps:
// - Every charge goes through attemptCharge with an idempotency key derived from server state (subscription id and
//   attempt counter, or the period it pays), never from the browser: two tabs, a resend or two workers share one charge.
// - A payment records what it buys (target plan, amount, period). A pending payment is always resolved with its own
//   key and amount, never re-priced.
// - The effect of ANY successful payment, however it was confirmed (directly, by webhook, on a later try), is applied
//   by one function, applyPayment, which checks the payment still matches the subscription's period and status.
//   When it no longer does (the customer canceled or changed path meanwhile), the payment is flagged for a refund.
// - Every state change is conditioned on the state that was read; every query is scoped to one organization.
import { billingEvents, billingPlans, flowMetrics, invoices, payments, recordAudit, subscriptions, usageCounters, type AnyPgDb } from '@factory/db';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { billingText, type Locale } from './messages';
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
  locale?: Locale;
  timeZone?: string;
};

export type BillingErrorCode = 'plan_not_found' | 'already_subscribed' | 'no_subscription' | 'payment_failed' | 'payment_pending' | 'not_allowed' | 'renewal_due' | 'not_applied';
export class BillingError extends Error {
  constructor(public readonly code: BillingErrorCode, message: string) {
    super(message);
  }
}

const now = (d: BillingDeps) => (d.now ? d.now() : new Date());
const text = (d: BillingDeps) => billingText(d.locale);
const ACCESS: Subscription['status'][] = ['trialing', 'active', 'past_due'];
const sameTime = (a: Date | null | undefined, b: Date | null | undefined) => !!a && !!b && a.getTime() === b.getTime();

// Card numbers must never reach our servers. Tokens follow an allowlist declared by each provider; labels may only
// be a brand and the last 4 digits ("Visa •••• 4242"), after normalizing look-alike characters (full-width digits...).
const LABEL = /^[\p{L}][\p{L} ]{0,19}(?: ?(?:•|\*|x|X){0,4} ?\d{4})?$/u;
export function assertSafePaymentMethod(provider: PaymentProvider, ref: string | null, label: string | null | undefined): void {
  if (ref !== null && !provider.isValidToken(ref)) throw new BillingError('not_allowed', 'invalid payment method token');
  if (label && !LABEL.test(label.normalize('NFKC'))) throw new BillingError('not_allowed', 'invalid payment method label');
}

async function activePlan(db: AnyPgDb, code: string): Promise<Plan> {
  const [plan] = await db.select().from(billingPlans).where(and(eq(billingPlans.code, code), eq(billingPlans.active, true)));
  if (!plan) throw new BillingError('plan_not_found', `plan ${code} not found or inactive`);
  return plan;
}
// Existing subscribers keep renewing a plan that was retired for new customers.
async function anyPlan(db: AnyPgDb, code: string): Promise<Plan> {
  const [plan] = await db.select().from(billingPlans).where(eq(billingPlans.code, code));
  if (!plan) throw new BillingError('plan_not_found', `plan ${code} not found`);
  return plan;
}

export async function getSubscription(db: AnyPgDb, organizationId: string): Promise<Subscription | null> {
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.organizationId, organizationId));
  return sub ?? null;
}
async function subscriptionById(db: AnyPgDb, id: string): Promise<Subscription | null> {
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.id, id));
  return sub ?? null;
}

// PostgreSQL keeps microseconds and JavaScript dates only milliseconds: compare at millisecond precision, or a
// period end written by the database itself (now(), a migration, a manual fix) would never match.
const samePeriod = (sub: Subscription) => sql`date_trunc('milliseconds', ${subscriptions.currentPeriodEnd}) = ${sub.currentPeriodEnd.toISOString()}::timestamp`;
const unchanged = (sub: Subscription) => and(eq(subscriptions.id, sub.id), eq(subscriptions.status, sub.status), samePeriod(sub));

// ---------------------------------------------------------------------------------------------------------------
// Charges

type ChargeRequest = {
  organizationId: string;
  subscriptionId: string | null;
  targetPlanCode: string;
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

// Marks a payment as settled (only from the expected state) and issues or marks its invoice. Safe to call twice.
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
    if (current.status === 'refunded' && updated) {
      // The invoice stays (it was issued) but is marked; access is left as is: a refund policy is the owner's decision.
      await tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.paymentId, current.id));
      await recordAudit(tx as unknown as AnyPgDb, { organizationId: current.organizationId, action: 'billing.refunded', targetType: 'payment', targetId: current.id, metadata: { amount: current.amountMinor, currency: current.currency } });
    }
    return current;
  });
}

// Flow metric "payment": declines are the customer's card, not a platform failure, so they count as "limited".
async function metric(db: AnyPgDb, outcome: 'success' | 'failure' | 'limited', startedAt: number) {
  await db.insert(flowMetrics).values({ flow: 'payment', outcome, durationMs: Math.max(0, Date.now() - startedAt) });
}

export async function attemptCharge(deps: BillingDeps, req: ChargeRequest): Promise<ChargeOutcome> {
  const { db, provider } = deps;
  if (!Number.isInteger(req.amountMinor) || req.amountMinor <= 0) throw new Error('attemptCharge needs a positive whole amount: free plans never reach the provider');
  const at = now(deps);
  const started = Date.now();
  const inserted = await db
    .insert(payments)
    .values({
      organizationId: req.organizationId,
      subscriptionId: req.subscriptionId,
      targetPlanCode: req.targetPlanCode,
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
  // A key reused for a different charge (other amount, plan or purpose) is refused: it must never buy one thing
  // with the payment of another.
  if (payment.amountMinor !== req.amountMinor || payment.currency !== req.currency || payment.reason !== req.reason || payment.targetPlanCode !== req.targetPlanCode) {
    throw new BillingError('not_allowed', 'idempotency key reused for a different charge');
  }
  // Already decided (an earlier attempt, a webhook or another worker): never ask the provider again.
  if (payment.status !== 'pending') return { status: payment.status === 'succeeded' ? 'succeeded' : 'failed', payment, invoiceNumber: await invoiceFor(db, payment.id), failureCode: payment.failureCode };

  if (!req.paymentMethodRef) {
    payment = await settle(db, payment, { status: 'failed', failureCode: 'no_payment_method' }, at);
    await metric(db, 'limited', started);
    return { status: payment.status === 'succeeded' ? 'succeeded' : 'failed', payment, invoiceNumber: null, failureCode: payment.failureCode };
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
  await metric(db, payment.status === 'succeeded' ? 'success' : 'limited', started);
  return { status: payment.status === 'succeeded' ? 'succeeded' : 'failed', payment, invoiceNumber: await invoiceFor(db, payment.id), failureCode: payment.failureCode };
}

// Re-asks the provider about a payment with exactly its own key and amount (returns it as is if already decided).
async function resolvePayment(deps: BillingDeps, payment: Payment, paymentMethodRef: string | null): Promise<ChargeOutcome> {
  return attemptCharge(deps, {
    organizationId: payment.organizationId,
    subscriptionId: payment.subscriptionId,
    targetPlanCode: payment.targetPlanCode!,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    reason: payment.reason as ChargeRequest['reason'],
    description: payment.description,
    idempotencyKey: payment.idempotencyKey,
    paymentMethodRef,
    periodStart: payment.periodStart ?? undefined,
    periodEnd: payment.periodEnd ?? undefined,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Applying a successful payment (the one place where money turns into access)

export type ApplyResult = 'applied' | 'already' | 'refund';

async function flagRefund(deps: BillingDeps, payment: Payment, at: Date): Promise<ApplyResult> {
  const rows = await deps.db.update(payments).set({ refundNeededAt: at }).where(and(eq(payments.id, payment.id), isNull(payments.refundNeededAt))).returning({ id: payments.id });
  if (rows.length > 0) await recordAudit(deps.db, { organizationId: payment.organizationId, action: 'billing.refund_needed', targetType: 'payment', targetId: payment.id, metadata: { reason: payment.reason, amount: payment.amountMinor, currency: payment.currency } });
  return 'refund';
}

export async function applyPayment(deps: BillingDeps, payment: Payment, at: Date = now(deps), retries = 1): Promise<ApplyResult> {
  const { db } = deps;
  if (payment.status !== 'succeeded') return 'already';
  const sub = payment.subscriptionId ? await subscriptionById(db, payment.subscriptionId) : null;
  if (!sub || sub.organizationId !== payment.organizationId) return flagRefund(deps, payment, at);
  const target = payment.targetPlanCode!;
  let rows: { id: string }[] = [];

  if (payment.reason === 'first_period') {
    if (sub.planCode === target && sameTime(sub.currentPeriodStart, payment.periodStart) && sub.status !== 'incomplete') return 'already';
    if (sub.status !== 'incomplete') return flagRefund(deps, payment, at);
    rows = await db
      .update(subscriptions)
      .set({ status: 'active', planCode: target, pendingPlanCode: null, currentPeriodStart: payment.periodStart!, currentPeriodEnd: payment.periodEnd!, anchorDay: payment.periodStart!.getUTCDate(), updatedAt: at })
      .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.status, 'incomplete')))
      .returning({ id: subscriptions.id });
    if (rows.length > 0) await recordAudit(db, { organizationId: sub.organizationId, action: 'billing.subscribe', targetType: 'subscription', targetId: sub.id, metadata: { plan: target, status: 'active' } });
  } else if (payment.reason === 'renewal' || payment.reason === 'retry') {
    if (sameTime(sub.currentPeriodStart, payment.periodStart) && sub.status !== 'canceled') return 'already';
    // A renewal pays the period that starts where the current one ends, for a subscription still meant to continue.
    if (!ACCESS.includes(sub.status) || sub.cancelAtPeriodEnd || !sameTime(sub.currentPeriodEnd, payment.periodStart)) return flagRefund(deps, payment, at);
    rows = await db
      .update(subscriptions)
      .set({
        status: 'active',
        planCode: target,
        // A plan change chosen after this charge was made stays pending for the next renewal.
        pendingPlanCode: sub.pendingPlanCode === target ? null : sub.pendingPlanCode,
        currentPeriodStart: payment.periodStart!,
        currentPeriodEnd: payment.periodEnd!,
        failedAttempts: 0,
        nextRetryAt: null,
        updatedAt: at,
      })
      .where(and(unchanged(sub), eq(subscriptions.cancelAtPeriodEnd, false)))
      .returning({ id: subscriptions.id });
  } else if (payment.reason === 'upgrade') {
    if (sub.planCode === target && sameTime(sub.currentPeriodEnd, payment.periodEnd)) return 'already';
    // A prorated upgrade only buys the rest of the period it was priced for.
    if (!(sub.status === 'active' || sub.status === 'trialing') || !sameTime(sub.currentPeriodEnd, payment.periodEnd)) return flagRefund(deps, payment, at);
    rows = await db
      .update(subscriptions)
      .set({ planCode: target, pendingPlanCode: null, upgradeAttempt: sub.upgradeAttempt + 1, updatedAt: at })
      .where(unchanged(sub))
      .returning({ id: subscriptions.id });
  }
  if (rows.length > 0) return 'applied';
  // The subscription changed between the read and the write: decide again on the fresh state (once).
  return retries > 0 ? applyPayment(deps, payment, at, retries - 1) : flagRefund(deps, payment, at);
}

// ---------------------------------------------------------------------------------------------------------------
// Subscribe

export async function subscribe(
  deps: BillingDeps,
  input: { organizationId: string; planCode: string; paymentMethodRef: string | null; paymentMethodLabel?: string | null; actorUserId?: string },
): Promise<Subscription> {
  const { db } = deps;
  const at = now(deps);
  assertSafePaymentMethod(deps.provider, input.paymentMethodRef, input.paymentMethodLabel);
  const plan = await activePlan(db, input.planCode);
  const existing = await getSubscription(db, input.organizationId);
  if (existing && ACCESS.includes(existing.status)) throw new BillingError('already_subscribed', 'the organization already has a subscription');

  // A first-period payment from an earlier try (pending, or confirmed by a webhook) is settled and applied first: it
  // must never be left behind when the customer takes another path.
  if (existing?.status === 'incomplete') {
    const [previous] = await db.select().from(payments).where(and(eq(payments.subscriptionId, existing.id), eq(payments.reason, 'first_period'), inArray(payments.status, ['pending', 'succeeded']), isNull(payments.refundNeededAt)));
    if (previous) {
      const r = await resolvePayment(deps, previous, existing.paymentMethodRef);
      if (r.status === 'pending') throw new BillingError('payment_pending', 'a previous payment is still being confirmed by the payment provider');
      if (r.status === 'succeeded' && (await applyPayment(deps, r.payment, at)) !== 'refund') return (await getSubscription(db, input.organizationId))!;
      if (r.status === 'failed') await db.update(subscriptions).set({ chargeAttempt: existing.chargeAttempt + 1, updatedAt: at }).where(and(eq(subscriptions.id, existing.id), eq(subscriptions.status, 'incomplete'), eq(subscriptions.chargeAttempt, existing.chargeAttempt)));
    }
  }

  const anchorDay = at.getUTCDate();
  const card = { provider: deps.provider.name, paymentMethodRef: input.paymentMethodRef, paymentMethodLabel: input.paymentMethodLabel ?? null };

  // Free plan, or a free trial (once per organization): no charge now.
  if (plan.priceMinor === 0 || (plan.trialDays > 0 && !existing)) {
    const trial = plan.priceMinor > 0;
    const end = trial ? addDays(at, plan.trialDays) : addInterval(at, plan.interval, anchorDay);
    const values = { ...card, planCode: plan.code, pendingPlanCode: null, status: (trial ? 'trialing' : 'active') as Subscription['status'], currentPeriodStart: at, currentPeriodEnd: end, trialEndsAt: trial ? end : null, anchorDay: end.getUTCDate(), cancelAtPeriodEnd: false, canceledAt: null, failedAttempts: 0, nextRetryAt: null, trialNoticeSentAt: null, updatedAt: at };
    const [sub] = await db
      .insert(subscriptions)
      .values({ organizationId: input.organizationId, ...values, createdAt: at })
      .onConflictDoUpdate({ target: subscriptions.organizationId, set: values, setWhere: inArray(subscriptions.status, ['canceled', 'incomplete']) })
      .returning();
    if (!sub) throw new BillingError('already_subscribed', 'the organization already has a subscription');
    await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.subscribe', targetType: 'subscription', targetId: sub.id, metadata: { plan: plan.code, status: sub.status } });
    return sub;
  }

  // Paid plan: the subscription exists first as "incomplete" (no access). Its id and attempt counter make the key,
  // so two tabs or a resend after a timeout share one charge.
  const [sub] = await db
    .insert(subscriptions)
    .values({ organizationId: input.organizationId, ...card, planCode: plan.code, status: 'incomplete', currentPeriodStart: at, currentPeriodEnd: at, anchorDay, createdAt: at, updatedAt: at })
    .onConflictDoUpdate({
      target: subscriptions.organizationId,
      // Back after canceling: a new attempt (new key). A row already incomplete keeps its attempt (same key).
      set: { ...card, status: 'incomplete', planCode: plan.code, pendingPlanCode: null, cancelAtPeriodEnd: false, canceledAt: null, failedAttempts: 0, nextRetryAt: null, trialEndsAt: null, anchorDay, updatedAt: at, chargeAttempt: sql`case when ${subscriptions.status} = 'canceled' then ${subscriptions.chargeAttempt} + 1 else ${subscriptions.chargeAttempt} end` },
      setWhere: inArray(subscriptions.status, ['canceled', 'incomplete']),
    })
    .returning();
  if (!sub) throw new BillingError('already_subscribed', 'the organization already has a subscription');
  const outcome = await attemptCharge(deps, {
    organizationId: input.organizationId,
    subscriptionId: sub.id,
    targetPlanCode: plan.code,
    amountMinor: plan.priceMinor,
    currency: plan.currency,
    reason: 'first_period',
    description: text(deps).firstPeriod(plan.name),
    idempotencyKey: `subscribe:${sub.id}:${sub.chargeAttempt}`,
    paymentMethodRef: input.paymentMethodRef,
    periodStart: at,
    periodEnd: addInterval(at, plan.interval, anchorDay),
  });
  if (outcome.status === 'pending') throw new BillingError('payment_pending', 'the payment provider did not answer; try again');
  if (outcome.status === 'failed') {
    // A new card is a new attempt; a resend of this one keeps getting the same decline.
    await db.update(subscriptions).set({ chargeAttempt: sub.chargeAttempt + 1, updatedAt: at }).where(and(eq(subscriptions.id, sub.id), eq(subscriptions.status, 'incomplete'), eq(subscriptions.chargeAttempt, sub.chargeAttempt)));
    throw new BillingError('payment_failed', outcome.failureCode ?? 'payment failed');
  }
  if ((await applyPayment(deps, outcome.payment, at)) === 'refund') throw new BillingError('not_applied', 'the payment could not be applied and was flagged for a refund');
  return (await getSubscription(db, input.organizationId))!;
}

// ---------------------------------------------------------------------------------------------------------------
// Change plan, cancel, resume, payment method

export async function changePlan(deps: BillingDeps, input: { organizationId: string; planCode: string; actorUserId?: string }): Promise<{ subscription: Subscription; effective: 'now' | 'next_period'; chargedMinor: number }> {
  const { db } = deps;
  const at = now(deps);
  let sub = await getSubscription(db, input.organizationId);
  if (!sub || !ACCESS.includes(sub.status)) throw new BillingError('no_subscription', 'no active subscription');
  const newPlan = await activePlan(db, input.planCode);

  // A previous upgrade not yet applied (pending, or confirmed by a webhook) is resolved first, with its own amount.
  const [previous] = await db.select().from(payments).where(and(eq(payments.subscriptionId, sub.id), eq(payments.reason, 'upgrade'), inArray(payments.status, ['pending', 'succeeded']), isNull(payments.refundNeededAt), sql`${payments.idempotencyKey} = ${`upgrade:${sub.id}:${sub.upgradeAttempt}`}`));
  if (previous) {
    const r = await resolvePayment(deps, previous, sub.paymentMethodRef);
    if (r.status === 'pending') throw new BillingError('payment_pending', 'a previous plan change is still being confirmed by the payment provider');
    if (r.status === 'succeeded') {
      const applied = await applyPayment(deps, r.payment, at);
      // Applied or not, that attempt is finished: the next one gets a new key.
      if (applied !== 'applied') await db.update(subscriptions).set({ upgradeAttempt: sub.upgradeAttempt + 1, updatedAt: at }).where(and(eq(subscriptions.id, sub.id), eq(subscriptions.upgradeAttempt, sub.upgradeAttempt)));
    } else {
      await db.update(subscriptions).set({ upgradeAttempt: sub.upgradeAttempt + 1, updatedAt: at }).where(and(eq(subscriptions.id, sub.id), eq(subscriptions.upgradeAttempt, sub.upgradeAttempt)));
    }
    sub = (await getSubscription(db, input.organizationId))!;
    if (!ACCESS.includes(sub.status)) throw new BillingError('no_subscription', 'no active subscription');
  }
  const current = sub;
  const audit = (effective: string, charged: number) => recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.change_plan', targetType: 'subscription', targetId: current.id, metadata: { from: current.planCode, to: newPlan.code, effective, charged } });

  const oldPlan = await anyPlan(db, current.planCode);
  if (newPlan.code === current.planCode) {
    const [updated] = await db.update(subscriptions).set({ pendingPlanCode: null, updatedAt: at }).where(eq(subscriptions.id, current.id)).returning();
    return { subscription: updated!, effective: 'now', chargedMinor: 0 };
  }
  const sameTerms = oldPlan.currency === newPlan.currency && oldPlan.interval === newPlan.interval;
  if (current.status === 'trialing' && sameTerms) {
    const [updated] = await db.update(subscriptions).set({ planCode: newPlan.code, pendingPlanCode: null, updatedAt: at }).where(unchanged(current)).returning();
    if (!updated) throw new BillingError('not_allowed', 'the subscription changed; try again');
    await audit('now', 0);
    return { subscription: updated, effective: 'now', chargedMinor: 0 };
  }
  if (!sameTerms || newPlan.priceMinor <= oldPlan.priceMinor) {
    // Cheaper (or free) plan, or different currency or interval: at the next renewal, nothing charged or refunded now.
    const [updated] = await db.update(subscriptions).set({ pendingPlanCode: newPlan.code, updatedAt: at }).where(eq(subscriptions.id, current.id)).returning();
    await audit('next_period', 0);
    await deps.notify({ organizationId: input.organizationId, kind: 'plan_changed', data: { plan: newPlan.name, effective: 'next_period', periodEnd: current.currentPeriodEnd.toISOString(), at: at.toISOString() } });
    return { subscription: updated!, effective: 'next_period', chargedMinor: 0 };
  }
  if (current.status === 'past_due') throw new BillingError('not_allowed', 'pay the pending balance before upgrading');
  // With the renewal due, the prorated difference would be 0: upgrading then would be free. Renew first.
  if (at.getTime() >= current.currentPeriodEnd.getTime()) throw new BillingError('renewal_due', 'the renewal is due; try again once it is processed');

  const amount = prorateUpgrade({ oldPriceMinor: oldPlan.priceMinor, newPriceMinor: newPlan.priceMinor, periodStart: current.currentPeriodStart, periodEnd: current.currentPeriodEnd, now: at });
  if (amount > 0) {
    const outcome = await attemptCharge(deps, {
      organizationId: input.organizationId,
      subscriptionId: current.id,
      targetPlanCode: newPlan.code,
      amountMinor: amount,
      currency: newPlan.currency,
      reason: 'upgrade',
      description: text(deps).upgrade(newPlan.name),
      idempotencyKey: `upgrade:${current.id}:${current.upgradeAttempt}`,
      paymentMethodRef: current.paymentMethodRef,
      periodStart: at,
      periodEnd: current.currentPeriodEnd,
    });
    if (outcome.status === 'pending') throw new BillingError('payment_pending', 'the payment provider did not answer; try again');
    if (outcome.status === 'failed') {
      // A new card is a new attempt, priced again at that moment.
      await db.update(subscriptions).set({ upgradeAttempt: current.upgradeAttempt + 1, updatedAt: at }).where(and(eq(subscriptions.id, current.id), eq(subscriptions.upgradeAttempt, current.upgradeAttempt)));
      throw new BillingError('payment_failed', outcome.failureCode ?? 'payment failed');
    }
    if ((await applyPayment(deps, outcome.payment, at)) === 'refund') throw new BillingError('not_applied', 'the subscription changed meanwhile; the charge was flagged for a refund');
  } else {
    const rows = await db.update(subscriptions).set({ planCode: newPlan.code, pendingPlanCode: null, updatedAt: at }).where(unchanged(current)).returning({ id: subscriptions.id });
    if (rows.length === 0) throw new BillingError('not_allowed', 'the subscription changed; try again');
  }
  await audit('now', amount);
  await deps.notify({ organizationId: input.organizationId, kind: 'plan_changed', data: { plan: newPlan.name, effective: 'now', charged: amount, currency: newPlan.currency, at: at.toISOString() } });
  return { subscription: (await getSubscription(db, input.organizationId))!, effective: 'now', chargedMinor: amount };
}

export async function cancel(deps: BillingDeps, input: { organizationId: string; atPeriodEnd: boolean; actorUserId?: string }): Promise<Subscription> {
  const { db } = deps;
  const at = now(deps);
  const sub = await getSubscription(db, input.organizationId);
  if (!sub || !ACCESS.includes(sub.status)) throw new BillingError('no_subscription', 'no active subscription');
  const set = input.atPeriodEnd ? { cancelAtPeriodEnd: true, updatedAt: at } : { status: 'canceled' as const, canceledAt: at, nextRetryAt: null, updatedAt: at };
  const [updated] = await db.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id)).returning();
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.cancel', targetType: 'subscription', targetId: sub.id, metadata: { atPeriodEnd: input.atPeriodEnd } });
  if (!input.atPeriodEnd) await deps.notify({ organizationId: input.organizationId, kind: 'subscription_canceled', data: { reason: 'customer', at: at.toISOString() } });
  return updated!;
}

export async function resume(deps: BillingDeps, input: { organizationId: string; actorUserId?: string }): Promise<Subscription> {
  const { db } = deps;
  const sub = await getSubscription(db, input.organizationId);
  if (!sub || !ACCESS.includes(sub.status)) throw new BillingError('no_subscription', 'no active subscription');
  const [updated] = await db.update(subscriptions).set({ cancelAtPeriodEnd: false, updatedAt: now(deps) }).where(eq(subscriptions.id, sub.id)).returning();
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.resume', targetType: 'subscription', targetId: sub.id });
  return updated!;
}

export async function updatePaymentMethod(deps: BillingDeps, input: { organizationId: string; paymentMethodRef: string; paymentMethodLabel: string; actorUserId?: string }): Promise<Subscription> {
  const { db } = deps;
  assertSafePaymentMethod(deps.provider, input.paymentMethodRef, input.paymentMethodLabel);
  const sub = await getSubscription(db, input.organizationId);
  if (!sub) throw new BillingError('no_subscription', 'no subscription');
  const [updated] = await db.update(subscriptions).set({ paymentMethodRef: input.paymentMethodRef, paymentMethodLabel: input.paymentMethodLabel, updatedAt: now(deps) }).where(eq(subscriptions.id, sub.id)).returning();
  await recordAudit(db, { organizationId: input.organizationId, actorUserId: input.actorUserId, action: 'billing.payment_method', targetType: 'subscription', targetId: sub.id, metadata: { label: input.paymentMethodLabel } });
  return updated!;
}

// ---------------------------------------------------------------------------------------------------------------
// Renewals, retries and trial notices (run by a background job)

async function advanceFree(deps: BillingDeps, sub: Subscription, plan: Plan, at: Date): Promise<boolean> {
  const rows = await deps.db
    .update(subscriptions)
    .set({ status: 'active', planCode: plan.code, pendingPlanCode: null, currentPeriodStart: sub.currentPeriodEnd, currentPeriodEnd: addInterval(sub.currentPeriodEnd, plan.interval, sub.anchorDay), failedAttempts: 0, nextRetryAt: null, updatedAt: at })
    .where(and(unchanged(sub), eq(subscriptions.cancelAtPeriodEnd, false)))
    .returning({ id: subscriptions.id });
  return rows.length > 0;
}

async function endSubscription(deps: BillingDeps, sub: Subscription, reason: 'customer' | 'payment_failed' | 'trial_ended', at: Date): Promise<boolean> {
  const rows = await deps.db.update(subscriptions).set({ status: 'canceled', canceledAt: at, nextRetryAt: null, updatedAt: at }).where(unchanged(sub)).returning({ id: subscriptions.id });
  if (rows.length === 0) return false;
  await recordAudit(deps.db, { organizationId: sub.organizationId, action: 'billing.canceled', targetType: 'subscription', targetId: sub.id, metadata: { reason } });
  await deps.notify({ organizationId: sub.organizationId, kind: 'subscription_canceled', data: { reason, at: at.toISOString() } });
  return true;
}

export type DueSummary = { renewed: number; failed: number; canceled: number; pending: number; trialNotices: number; errors: number; refundNeeded: { organizationId: string; paymentId: string }[] };

async function renewOne(deps: BillingDeps, read: Subscription, summary: DueSummary, at: Date) {
  const { db } = deps;
  // Read again right before charging: a cancellation since the batch started must win.
  const sub = await getSubscription(db, read.organizationId);
  if (!sub || sub.id !== read.id || sub.status !== read.status || !sameTime(sub.currentPeriodEnd, read.currentPeriodEnd)) return;
  if (sub.cancelAtPeriodEnd) {
    if (await endSubscription(deps, sub, 'customer', at)) summary.canceled += 1;
    return;
  }
  const isRetry = sub.status === 'past_due';
  const key = isRetry ? `retry:${sub.id}:${sub.currentPeriodEnd.toISOString()}:${sub.failedAttempts}` : `renew:${sub.id}:${sub.currentPeriodEnd.toISOString()}`;
  // A charge for this period and attempt already exists (pending after an outage, or settled by a webhook): resolve
  // that exact payment with its own amount and plan, even if prices or the chosen plan changed since.
  const [existing] = await db.select().from(payments).where(eq(payments.idempotencyKey, key));
  let outcome: ChargeOutcome;
  if (existing) {
    outcome = await resolvePayment(deps, existing, sub.paymentMethodRef);
  } else {
    const plan = await anyPlan(db, sub.pendingPlanCode ?? sub.planCode);
    if (plan.priceMinor === 0) {
      // Free plan: nothing to charge, the period simply moves on.
      if (await advanceFree(deps, sub, plan, at)) summary.renewed += 1;
      return;
    }
    outcome = await attemptCharge(deps, {
      organizationId: sub.organizationId,
      subscriptionId: sub.id,
      targetPlanCode: plan.code,
      amountMinor: plan.priceMinor,
      currency: plan.currency,
      reason: isRetry ? 'retry' : 'renewal',
      description: text(deps).renewal(plan.name),
      idempotencyKey: key,
      paymentMethodRef: sub.paymentMethodRef,
      periodStart: sub.currentPeriodEnd,
      periodEnd: addInterval(sub.currentPeriodEnd, plan.interval, sub.anchorDay),
    });
  }
  if (outcome.status === 'pending') {
    summary.pending += 1;
    return;
  }
  if (outcome.status === 'succeeded') {
    const r = await applyPayment(deps, outcome.payment, at);
    if (r === 'applied') {
      summary.renewed += 1;
      const bought = await anyPlan(db, outcome.payment.targetPlanCode!);
      await deps.notify({ organizationId: sub.organizationId, kind: 'payment_succeeded', data: { invoice: outcome.invoiceNumber, amount: outcome.payment.amountMinor, currency: outcome.payment.currency, plan: bought.name } });
    } else if (r === 'refund') {
      // Charged, but the subscription changed meanwhile (canceled by the customer): never reactivate it.
      summary.refundNeeded.push({ organizationId: sub.organizationId, paymentId: outcome.payment.id });
      const latest = await getSubscription(db, sub.organizationId);
      if (latest && latest.status !== 'canceled' && latest.cancelAtPeriodEnd && sameTime(latest.currentPeriodEnd, sub.currentPeriodEnd) && (await endSubscription(deps, latest, 'customer', at))) summary.canceled += 1;
    }
    return;
  }
  // A trial that ends with no payment method simply ends: no retries, no extra free week.
  if (sub.status === 'trialing' && outcome.failureCode === 'no_payment_method') {
    if (await endSubscription(deps, sub, 'trial_ended', at)) summary.canceled += 1;
    return;
  }
  const attempts = sub.failedAttempts + 1;
  const next = nextRetryAt(at, attempts);
  if (!next) {
    if (await endSubscription(deps, sub, 'payment_failed', at)) summary.canceled += 1;
    return;
  }
  const rows = await db.update(subscriptions).set({ status: 'past_due', failedAttempts: attempts, nextRetryAt: next, updatedAt: at }).where(and(unchanged(sub), eq(subscriptions.failedAttempts, sub.failedAttempts))).returning({ id: subscriptions.id });
  if (rows.length > 0) {
    summary.failed += 1;
    await deps.notify({ organizationId: sub.organizationId, kind: 'payment_failed', data: { reason: outcome.failureCode, nextRetry: next.toISOString(), amount: outcome.payment.amountMinor, currency: outcome.payment.currency } });
  }
}

export async function runDue(deps: BillingDeps): Promise<DueSummary> {
  const { db } = deps;
  const at = now(deps);
  const summary: DueSummary = { renewed: 0, failed: 0, canceled: 0, pending: 0, trialNotices: 0, errors: 0, refundNeeded: [] };
  const due = await db
    .select()
    .from(subscriptions)
    .where(or(and(inArray(subscriptions.status, ['active', 'trialing']), lte(subscriptions.currentPeriodEnd, at)), and(eq(subscriptions.status, 'past_due'), lte(subscriptions.nextRetryAt, at))));
  for (const sub of due) {
    // One broken subscription (a deleted plan, a provider quirk) never stops the rest of the batch.
    try {
      await renewOne(deps, sub, summary, at);
    } catch (error) {
      summary.errors += 1;
      await recordAudit(db, { organizationId: sub.organizationId, action: 'billing.renewal_error', targetType: 'subscription', targetId: sub.id, metadata: { error: (error instanceof Error ? error.message : String(error)).slice(0, 300) } });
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
  let settled: Payment | null = null;
  let result: WebhookResult;
  try {
    // Recording the event and settling the payment are one transaction: if it fails, the event is not marked as
    // seen, so the provider's redelivery is processed instead of being dropped as a duplicate.
    result = await deps.db.transaction(async (tx) => {
      const fresh = await tx.insert(billingEvents).values({ provider: deps.provider.name, eventId: event.id, type: event.type }).onConflictDoNothing().returning();
      if (fresh.length === 0) return { ok: true, duplicate: true };
      const [payment] = await tx.select().from(payments).where(and(eq(payments.idempotencyKey, event.idempotencyKey), eq(payments.provider, deps.provider.name)));
      if (!payment) return { ok: true, reason: 'unknown_payment' as const }; // reconciliation reports it
      const status = event.type === 'charge.succeeded' ? 'succeeded' : event.type === 'charge.failed' ? 'failed' : 'refunded';
      settled = await settle(tx as unknown as AnyPgDb, payment, { status, providerRef: event.providerRef }, now(deps));
      return { ok: true };
    });
  } catch (error) {
    // Leave a trace, so a webhook that always fails is noticed.
    await recordAudit(deps.db, { action: 'billing.webhook_error', metadata: { provider: deps.provider.name, eventId: event.id.slice(0, 100), type: event.type, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) } });
    throw error;
  }
  // The money became access here too: the same single function decides what the payment buys, or flags a refund.
  const paid = settled as Payment | null;
  if (paid?.status === 'succeeded') await applyPayment(deps, paid);
  return result;
}

export type Mismatch = { kind: 'missing_in_db' | 'missing_at_provider' | 'amount' | 'status' | 'pending_too_long' | 'refund_needed'; idempotencyKey: string; detail: string };
export const PENDING_ALERT_HOURS = 6;

// Daily: what the provider charged must match our payments, one by one; payments stuck pending and charges flagged
// for a refund are reported until someone resolves them.
export async function reconcile(deps: BillingDeps, since: Date): Promise<Mismatch[]> {
  const at = now(deps);
  const theirs = await deps.provider.listCharges(addDays(since, -1));
  // Ours: everything created or settled in the window, and every payment still pending (wherever it started).
  const ours = await deps.db
    .select()
    .from(payments)
    .where(and(eq(payments.provider, deps.provider.name), or(eq(payments.status, 'pending'), gte(payments.createdAt, addDays(since, -1)), gte(payments.settledAt, addDays(since, -1)))));
  const byKey = new Map(ours.map((p) => [p.idempotencyKey, p]));
  const theirKeys = new Set(theirs.map((c) => c.idempotencyKey));
  const out: Mismatch[] = [];
  for (const c of theirs) {
    // An older payment of ours (outside the window) may own it: look it up before calling it missing.
    const p = byKey.get(c.idempotencyKey) ?? (await deps.db.select().from(payments).where(eq(payments.idempotencyKey, c.idempotencyKey)))[0];
    if (!p) out.push({ kind: 'missing_in_db', idempotencyKey: c.idempotencyKey, detail: `${c.providerRef} ${c.status} ${c.amountMinor} ${c.currency}` });
    else if (p.amountMinor !== c.amountMinor || p.currency !== c.currency) out.push({ kind: 'amount', idempotencyKey: c.idempotencyKey, detail: `nuestro ${p.amountMinor} ${p.currency}, proveedor ${c.amountMinor} ${c.currency}` });
    else if (p.status !== c.status && !(p.status === 'refunded' && c.status === 'succeeded')) out.push({ kind: 'status', idempotencyKey: c.idempotencyKey, detail: `nuestro ${p.status}, proveedor ${c.status}` });
  }
  for (const p of ours) {
    const inWindow = (p.settledAt ?? p.createdAt) >= since;
    if (inWindow && (p.status === 'succeeded' || p.status === 'refunded') && !theirKeys.has(p.idempotencyKey)) out.push({ kind: 'missing_at_provider', idempotencyKey: p.idempotencyKey, detail: `${p.amountMinor} ${p.currency}` });
    if (p.status === 'pending' && at.getTime() - p.createdAt.getTime() > PENDING_ALERT_HOURS * 3_600_000 && !theirKeys.has(p.idempotencyKey)) {
      out.push({ kind: 'pending_too_long', idempotencyKey: p.idempotencyKey, detail: `${p.amountMinor} ${p.currency} pendiente desde ${p.createdAt.toISOString()}` });
    }
  }
  const toRefund = await deps.db.select().from(payments).where(and(eq(payments.provider, deps.provider.name), eq(payments.status, 'succeeded'), isNotNull(payments.refundNeededAt)));
  for (const p of toRefund) out.push({ kind: 'refund_needed', idempotencyKey: p.idempotencyKey, detail: `${p.amountMinor} ${p.currency}: cobrado sin poder aplicarse (${p.reason}); reembolsar` });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Plan limits (always checked on the server) and organization-scoped reads

const FREE_PLAN = 'free';
const periodFor = (metric: string, at: Date, timeZone?: string) => (metric.endsWith('_per_month') ? monthKey(at, timeZone ?? process.env.APP_TIMEZONE ?? 'UTC') : 'total');

export async function planFor(db: AnyPgDb, organizationId: string): Promise<Plan | null> {
  const sub = await getSubscription(db, organizationId);
  if (sub && ACCESS.includes(sub.status)) return anyPlan(db, sub.planCode).catch(() => null);
  return activePlan(db, FREE_PLAN).catch(() => null);
}

type LimitInput = { organizationId: string; metric: string; increment?: number; now?: Date; timeZone?: string };

const MAX_STEP = 1_000_000;
const assertGrowth = (by: number, allowZero = false) => {
  if (!Number.isInteger(by) || by < (allowZero ? 0 : 1) || by > MAX_STEP) throw new BillingError('not_allowed', 'usage can only grow by a positive whole number');
};
// Metric names are plain identifiers, never object internals such as "__proto__".
const assertMetric = (metric: string) => {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(metric) || metric === '__proto__' || metric === 'constructor') throw new BillingError('not_allowed', 'invalid metric name');
};
const limitOf = (plan: Plan, metric: string): number | undefined => (Object.prototype.hasOwnProperty.call(plan.limits, metric) ? plan.limits[metric] : undefined);

export async function checkLimit(db: AnyPgDb, input: LimitInput): Promise<LimitStatus> {
  assertMetric(input.metric);
  assertGrowth(input.increment ?? 1, true);
  const plan = await planFor(db, input.organizationId);
  if (!plan) return { allowed: false, limit: 0, used: 0, near: false }; // no subscription and no free plan
  const [row] = await db.select({ value: usageCounters.value }).from(usageCounters).where(and(eq(usageCounters.organizationId, input.organizationId), eq(usageCounters.metric, input.metric), eq(usageCounters.period, periodFor(input.metric, input.now ?? new Date(), input.timeZone))));
  return limitStatus(limitOf(plan, input.metric), row?.value ?? 0, input.increment ?? 1);
}

// Records usage without checking a limit (counting only).
export async function recordUsage(db: AnyPgDb, input: { organizationId: string; metric: string; by?: number; now?: Date; timeZone?: string }): Promise<void> {
  const by = input.by ?? 1;
  assertGrowth(by);
  assertMetric(input.metric);
  await db
    .insert(usageCounters)
    .values({ organizationId: input.organizationId, metric: input.metric, period: periodFor(input.metric, input.now ?? new Date(), input.timeZone), value: by })
    .onConflictDoUpdate({ target: [usageCounters.organizationId, usageCounters.metric, usageCounters.period], set: { value: sql`${usageCounters.value} + ${by}` } });
}

// Checks and records in one statement: two requests at once can never both take the last free slot.
export async function consumeUsage(db: AnyPgDb, input: LimitInput): Promise<LimitStatus> {
  const by = input.increment ?? 1;
  assertGrowth(by);
  assertMetric(input.metric);
  const plan = await planFor(db, input.organizationId);
  if (!plan) return { allowed: false, limit: 0, used: 0, near: false };
  const limit = limitOf(plan, input.metric);
  const period = periodFor(input.metric, input.now ?? new Date(), input.timeZone);
  if (limit === undefined) {
    await recordUsage(db, { ...input, by });
    return limitStatus(undefined, 0, by);
  }
  if (by > limit) return { ...limitStatus(limit, 0, by), allowed: false };
  const rows = await db
    .insert(usageCounters)
    .values({ organizationId: input.organizationId, metric: input.metric, period, value: by })
    .onConflictDoUpdate({ target: [usageCounters.organizationId, usageCounters.metric, usageCounters.period], set: { value: sql`${usageCounters.value} + ${by}` }, setWhere: sql`${usageCounters.value} + ${by} <= ${limit}` })
    .returning({ value: usageCounters.value });
  if (rows.length === 0) {
    const [row] = await db.select({ value: usageCounters.value }).from(usageCounters).where(and(eq(usageCounters.organizationId, input.organizationId), eq(usageCounters.metric, input.metric), eq(usageCounters.period, period)));
    return { ...limitStatus(limit, row?.value ?? limit, by), allowed: false };
  }
  return { ...limitStatus(limit, rows[0]!.value - by, by), allowed: true };
}

export async function listInvoices(db: AnyPgDb, organizationId: string, limit = 50) {
  return db.select().from(invoices).where(eq(invoices.organizationId, organizationId)).orderBy(desc(invoices.seq)).limit(Math.min(limit, 200));
}

export async function listPayments(db: AnyPgDb, organizationId: string, limit = 50) {
  return db.select().from(payments).where(eq(payments.organizationId, organizationId)).orderBy(desc(payments.createdAt)).limit(Math.min(limit, 200));
}
