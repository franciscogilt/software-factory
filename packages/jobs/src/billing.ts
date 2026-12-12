// Billing in the background: renewals and retries every hour, a daily reconciliation with the provider, and the
// customer notices as emails. Enabled only when the product declares a payment provider (BILLING_PROVIDER).
import { createHash } from 'node:crypto';
import { reconcile, runDue, SimulatedProvider, type BillingDeps, type Notice, type PaymentProvider } from '@factory/billing';
import { memberships, recordAudit, users, type AnyPgDb } from '@factory/db';
import { and, eq, inArray } from 'drizzle-orm';
import { noticeText, type NoticeLocale } from './billing-messages';
import { EMAIL_JOB } from './email';
import { enqueue } from './queue';

export function createProvider(db: AnyPgDb, env: NodeJS.ProcessEnv): PaymentProvider | null {
  const name = env.BILLING_PROVIDER;
  if (!name) return null;
  if (name === 'simulated') {
    if (!env.BILLING_WEBHOOK_SECRET) throw new Error('BILLING_WEBHOOK_SECRET is required');
    // The simulated provider accepts test tokens, so in production it would give the service away for free.
    // Staging and demos opt in explicitly; production never sets this.
    // Allowed by default only in development and tests; anywhere else (production, an image without NODE_ENV)
    // it needs an explicit opt-in, so a missing variable can never turn it on.
    const devOrTest = ['development', 'test'].includes((env.NODE_ENV ?? '').toLowerCase());
    if (!devOrTest && env.BILLING_ALLOW_SIMULATED !== 'yes') {
      throw new Error('BILLING_PROVIDER=simulated is refused outside development and tests (set BILLING_ALLOW_SIMULATED=yes only for staging or demos)');
    }
    return new SimulatedProvider(db, env.BILLING_WEBHOOK_SECRET);
  }
  // Azul and Stripe adapters plug in here once there is a contract and test credentials.
  throw new Error(`Unknown BILLING_PROVIDER "${name}"`);
}

// The organization's language is not stored yet, so each notice goes in Spanish, then English (texts live in
// billing-messages.ts). Once organizations have a language, pass it here and send only that one.
export function noticeEmail(n: Notice, locales: NoticeLocale[] = ['es', 'en']): { subject: string; text: string } {
  const parts = locales.map((l) => noticeText(n, l));
  return { subject: parts.map((p) => p.subject).join(' / '), text: parts.map((p) => p.body).join('\n\n---\n\n') };
}

// Billing notices go to the organization's owners and admins, once per notice (idempotency key).
export function createNotifier(db: AnyPgDb): (n: Notice) => Promise<void> {
  return async (n) => {
    const recipients = await db
      .select({ email: users.email })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.organizationId, n.organizationId), inArray(memberships.role, ['owner', 'admin'])));
    const { subject, text } = noticeEmail(n);
    const digest = createHash('sha256').update(JSON.stringify(n)).digest('hex').slice(0, 24);
    for (const r of recipients) {
      if (!r.email) continue;
      await enqueue(db, { type: EMAIL_JOB, payload: { to: r.email, subject, text }, organizationId: n.organizationId, idempotencyKey: `billing:${n.kind}:${digest}:${r.email}` });
    }
  };
}

export async function runBillingDue(deps: BillingDeps, alertEmail?: string, now: Date = new Date()) {
  const summary = await runDue(deps);
  const { refundNeeded, ...counts } = summary;
  if (Object.values(counts).some((v) => v > 0) || refundNeeded.length > 0) console.log(`billing: ${JSON.stringify({ ...counts, refundNeeded: refundNeeded.length })}`);
  // A person must act on these: a charge made after the customer canceled (refund it) or renewals that errored.
  if (alertEmail && (refundNeeded.length > 0 || summary.errors > 0)) {
    const lines = refundNeeded.map((r) => `- Reembolsar el pago ${r.paymentId} (organización ${r.organizationId}): se cobró después de que el cliente cancelara.`);
    if (summary.errors > 0) lines.push(`- ${summary.errors} renovaciones fallaron por un error: ver la auditoría (billing.renewal_error).`);
    await enqueue(deps.db, {
      type: EMAIL_JOB,
      payload: { to: alertEmail, subject: 'Alerta de facturación: requiere una acción', text: `La renovación de suscripciones necesita que alguien revise esto:\n\n${lines.join('\n')}` },
      idempotencyKey: `billing-due-alert:${createHash('sha256').update(lines.join('|')).digest('hex').slice(0, 24)}:${now.toISOString().slice(0, 10)}`,
    });
  }
  return summary;
}

// Daily: compares the provider's charges with ours. Any difference is audited and emailed to ALERT_EMAIL (once a day).
export async function runReconciliation(deps: BillingDeps, alertEmail: string | undefined, now: Date = new Date()) {
  const since = new Date(now.getTime() - 2 * 86_400_000);
  const mismatches = await reconcile(deps, since);
  if (mismatches.length === 0) return mismatches;
  await recordAudit(deps.db, { action: 'billing.reconcile_mismatch', metadata: { count: mismatches.length, mismatches: mismatches.slice(0, 50) } });
  if (alertEmail) {
    const lines = mismatches.slice(0, 50).map((m) => `- ${m.kind}: ${m.idempotencyKey} (${m.detail})`).join('\n');
    await enqueue(deps.db, {
      type: EMAIL_JOB,
      payload: { to: alertEmail, subject: `Alerta: ${mismatches.length} diferencias en la conciliación de pagos`, text: `La conciliación diaria con el proveedor ${deps.provider.name} encontró diferencias. Revisarlas antes de cualquier reembolso o reintento manual:\n\n${lines}` },
      idempotencyKey: `billing-reconcile:${now.toISOString().slice(0, 10)}`,
    });
  }
  return mismatches;
}
