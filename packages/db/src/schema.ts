import { bigint, bigserial, boolean, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// Auth.js tables (shape required by @auth/drizzle-adapter).
export const users = pgTable('user', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text('name'),
  email: text('email').unique(),
  emailVerified: timestamp('emailVerified', { mode: 'date' }),
  image: text('image'),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
  // Set when the person asked to delete their account; the data is erased after the grace period.
  deletionRequestedAt: timestamp('deletionRequestedAt', { mode: 'date' }),
});

export const accounts = pgTable(
  'account',
  {
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    provider: text('provider').notNull(),
    providerAccountId: text('providerAccountId').notNull(),
    refresh_token: text('refresh_token'),
    access_token: text('access_token'),
    expires_at: integer('expires_at'),
    token_type: text('token_type'),
    scope: text('scope'),
    id_token: text('id_token'),
    session_state: text('session_state'),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerAccountId] })],
);

export const sessions = pgTable('session', {
  sessionToken: text('sessionToken').primaryKey(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expires: timestamp('expires', { mode: 'date' }).notNull(),
});

export const verificationTokens = pgTable(
  'verificationToken',
  {
    identifier: text('identifier').notNull(),
    token: text('token').notNull(),
    expires: timestamp('expires', { mode: 'date' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.identifier, t.token] })],
);

// Multi-tenant model: every business row belongs to an organization.
export const roleEnum = pgEnum('role', ['owner', 'admin', 'member']);
export type Role = (typeof roleEnum.enumValues)[number];

export const organizations = pgTable('organization', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
});

export const memberships = pgTable(
  'membership',
  {
    organizationId: uuid('organizationId').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull().default('member'),
    createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId] })],
);

// Two-step verification (TOTP). The secret is stored encrypted; see apps/web/src/lib/mfa.ts.
export const userTotp = pgTable('user_totp', {
  userId: text('userId').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  secretEncrypted: text('secretEncrypted').notNull(),
  confirmedAt: timestamp('confirmedAt', { mode: 'date' }),
  failedAttempts: integer('failedAttempts').notNull().default(0),
  lockedUntil: timestamp('lockedUntil', { mode: 'date' }),
  // Last accepted 30-second time step; a code from the same or an older step is a replay and is rejected.
  lastUsedStep: bigint('lastUsedStep', { mode: 'number' }),
});

// A session counts as verified only if it has a row here. Deleted with the session.
export const mfaSessions = pgTable('mfa_session', {
  sessionToken: text('sessionToken').primaryKey().references(() => sessions.sessionToken, { onDelete: 'cascade' }),
  verifiedAt: timestamp('verifiedAt', { mode: 'date' }).notNull().defaultNow(),
});

// One-time recovery codes, stored only as hashes.
export const recoveryCodes = pgTable(
  'recovery_code',
  {
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('codeHash').notNull(),
    usedAt: timestamp('usedAt', { mode: 'date' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.codeHash] })],
);

// Append-only record of who did what. A database trigger rejects UPDATE and DELETE.
// actorUserId and organizationId are plain columns (no foreign keys) so history survives deletions.
export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  organizationId: uuid('organizationId'),
  actorUserId: text('actorUserId'),
  action: text('action').notNull(),
  targetType: text('targetType'),
  targetId: text('targetId'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
});

// Background jobs on PostgreSQL: retries with growing delays, one-time delivery by idempotency key.
export const jobStatusEnum = pgEnum('job_status', ['queued', 'running', 'succeeded', 'dead']);

export const jobs = pgTable('job', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: text('type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  organizationId: uuid('organizationId'),
  status: jobStatusEnum('status').notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('maxAttempts').notNull().default(5),
  runAt: timestamp('runAt', { mode: 'date' }).notNull().defaultNow(),
  lockedAt: timestamp('lockedAt', { mode: 'date' }),
  lastError: text('lastError'),
  idempotencyKey: text('idempotencyKey').unique(),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
  finishedAt: timestamp('finishedAt', { mode: 'date' }),
});

// Attempt limits with progressive blocking (login links, recovery). One row per key.
export const rateLimits = pgTable('rate_limit', {
  key: text('key').primaryKey(),
  count: integer('count').notNull().default(0),
  windowStart: timestamp('windowStart', { mode: 'date' }).notNull(),
  strikes: integer('strikes').notNull().default(0),
  blockedUntil: timestamp('blockedUntil', { mode: 'date' }),
});

// Outcome and duration of critical flows (sign-in link, two-step verification...). Feeds metrics and alerts.
export const flowMetrics = pgTable(
  'flow_metric',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    flow: text('flow').notNull(),
    outcome: text('outcome').notNull(), // 'success' | 'failure' | 'limited' (expected refusals are not failures)
    durationMs: integer('durationMs').notNull().default(0),
    createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [index('flow_metric_created_idx').on(t.createdAt)],
);

// One row per alert condition, so an ongoing problem sends one message (and a reminder), not one per check.
export const alertState = pgTable('alert_state', {
  key: text('key').primaryKey(),
  active: boolean('active').notNull().default(false),
  firedAt: timestamp('firedAt', { mode: 'date' }),
  lastNotifiedAt: timestamp('lastNotifiedAt', { mode: 'date' }),
  detail: text('detail'),
});

// Which version of the terms each person accepted, and when. Kept as proof; erased with the account.
export const termsAcceptances = pgTable(
  'terms_acceptance',
  {
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    acceptedAt: timestamp('acceptedAt', { mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.version] })],
);

// Consent decisions by category (for example "analytics"). The latest row per category is the current decision.
export const consents = pgTable('consent', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  category: text('category').notNull(),
  granted: boolean('granted').notNull(),
  policyVersion: text('policyVersion').notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------------------------------------------
// Billing (optional module, enabled by product.config.yaml `payments`). Amounts are in minor units (cents).
// Card numbers never reach these tables: only the provider's token and a display label.
export const planIntervalEnum = pgEnum('plan_interval', ['month', 'year']);
// 'incomplete': created before its first charge settles, so two tabs or a resend share one charge. Grants no access.
export const subscriptionStatusEnum = pgEnum('subscription_status', ['incomplete', 'trialing', 'active', 'past_due', 'canceled']);
export const paymentStatusEnum = pgEnum('payment_status', ['pending', 'succeeded', 'failed', 'refunded']);

export const billingPlans = pgTable('billing_plan', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  priceMinor: integer('priceMinor').notNull(),
  currency: text('currency').notNull(),
  interval: planIntervalEnum('interval').notNull().default('month'),
  trialDays: integer('trialDays').notNull().default(0),
  // Per-plan limits, e.g. { members: 3, appointments_per_month: 200 }. Missing key = unlimited.
  limits: jsonb('limits').$type<Record<string, number>>().notNull().default({}),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
});

export const subscriptions = pgTable(
  'subscription',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organizationId').notNull().unique().references(() => organizations.id, { onDelete: 'cascade' }),
    planCode: text('planCode').notNull().references(() => billingPlans.code),
    // A cheaper plan chosen mid-period takes effect at the next renewal.
    pendingPlanCode: text('pendingPlanCode').references(() => billingPlans.code),
    status: subscriptionStatusEnum('status').notNull(),
    currentPeriodStart: timestamp('currentPeriodStart', { mode: 'date' }).notNull(),
    currentPeriodEnd: timestamp('currentPeriodEnd', { mode: 'date' }).notNull(),
    trialEndsAt: timestamp('trialEndsAt', { mode: 'date' }),
    // Day of month renewals keep (31 stays 31: Feb 28, Mar 31, Apr 30...).
    anchorDay: integer('anchorDay').notNull().default(1),
    // Attempt counters make each new try (after a decline) a new charge, while a resend of the same try is the same one.
    chargeAttempt: integer('chargeAttempt').notNull().default(0),
    upgradeAttempt: integer('upgradeAttempt').notNull().default(0),
    trialNoticeSentAt: timestamp('trialNoticeSentAt', { mode: 'date' }),
    cancelAtPeriodEnd: boolean('cancelAtPeriodEnd').notNull().default(false),
    canceledAt: timestamp('canceledAt', { mode: 'date' }),
    provider: text('provider').notNull(),
    paymentMethodRef: text('paymentMethodRef'), // provider token, never a card number
    paymentMethodLabel: text('paymentMethodLabel'), // e.g. "Visa •••• 4242"
    failedAttempts: integer('failedAttempts').notNull().default(0),
    nextRetryAt: timestamp('nextRetryAt', { mode: 'date' }),
    createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [index('subscription_due_idx').on(t.status, t.currentPeriodEnd), index('subscription_retry_idx').on(t.status, t.nextRetryAt)],
);

export const payments = pgTable(
  'payment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organizationId').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscriptionId').references(() => subscriptions.id, { onDelete: 'set null' }),
    amountMinor: integer('amountMinor').notNull(),
    currency: text('currency').notNull(),
    status: paymentStatusEnum('status').notNull().default('pending'),
    reason: text('reason').notNull(), // 'first_period' | 'renewal' | 'retry' | 'upgrade'
    // What the payment buys: the plan it pays for. A settled payment applies exactly this, nothing read later.
    targetPlanCode: text('targetPlanCode').references(() => billingPlans.code),
    description: text('description').notNull(),
    // One charge per key, whatever happens: double clicks, job retries, two workers at once.
    idempotencyKey: text('idempotencyKey').notNull().unique(),
    provider: text('provider').notNull(),
    providerRef: text('providerRef').unique(),
    failureCode: text('failureCode'),
    // Charged but its effect could no longer be applied (the customer canceled or changed path meanwhile): to refund.
    refundNeededAt: timestamp('refundNeededAt', { mode: 'date' }),
    periodStart: timestamp('periodStart', { mode: 'date' }),
    periodEnd: timestamp('periodEnd', { mode: 'date' }),
    createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
    settledAt: timestamp('settledAt', { mode: 'date' }),
  },
  (t) => [index('payment_org_idx').on(t.organizationId, t.createdAt)],
);

// Invoice numbers F-000001, increasing (a rolled-back insert can leave a gap). Not a fiscal receipt: e-CF is a separate module.
export const invoices = pgTable('invoice', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  number: text('number').notNull().unique(),
  organizationId: uuid('organizationId').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  paymentId: uuid('paymentId').notNull().unique().references(() => payments.id),
  amountMinor: integer('amountMinor').notNull(),
  currency: text('currency').notNull(),
  description: text('description').notNull(),
  periodStart: timestamp('periodStart', { mode: 'date' }),
  periodEnd: timestamp('periodEnd', { mode: 'date' }),
  status: text('status').notNull().default('issued'), // 'issued' | 'refunded'
  issuedAt: timestamp('issuedAt', { mode: 'date' }).notNull().defaultNow(),
});

// Provider webhooks: the primary key makes processing the same event twice impossible.
export const billingEvents = pgTable(
  'billing_event',
  {
    provider: text('provider').notNull(),
    eventId: text('eventId').notNull(),
    type: text('type').notNull(),
    receivedAt: timestamp('receivedAt', { mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.eventId] })],
);

// Usage per organization, metric and period (e.g. "appointments_per_month" / "2026-12"), for plan limits.
export const usageCounters = pgTable(
  'usage_counter',
  {
    organizationId: uuid('organizationId').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
    metric: text('metric').notNull(),
    period: text('period').notNull(),
    value: integer('value').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.metric, t.period] })],
);

// Charges as the SIMULATED provider sees them (its own "server side"). Unused with a real provider.
export const simulatedCharges = pgTable('billing_simulated_charge', {
  ref: text('ref').primaryKey(),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  amountMinor: integer('amountMinor').notNull(),
  currency: text('currency').notNull(),
  status: text('status').notNull(), // 'succeeded' | 'failed'
  failureCode: text('failureCode'),
  createdAt: timestamp('createdAt', { mode: 'date' }).notNull().defaultNow(),
});
