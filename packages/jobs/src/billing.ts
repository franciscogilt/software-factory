// Billing in the background: renewals and retries every hour, a daily reconciliation with the provider, and the
// customer notices as emails. Enabled only when the product declares a payment provider (BILLING_PROVIDER).
import { createHash } from 'node:crypto';
import { formatMoney, reconcile, runDue, SimulatedProvider, type BillingDeps, type Notice, type PaymentProvider } from '@factory/billing';
import { memberships, recordAudit, users, type AnyPgDb } from '@factory/db';
import { and, eq, inArray } from 'drizzle-orm';
import { EMAIL_JOB } from './email';
import { enqueue } from './queue';

export function createProvider(db: AnyPgDb, env: NodeJS.ProcessEnv): PaymentProvider | null {
  const name = env.BILLING_PROVIDER;
  if (!name) return null;
  if (name === 'simulated') {
    if (!env.BILLING_WEBHOOK_SECRET) throw new Error('BILLING_WEBHOOK_SECRET is required');
    // The simulated provider accepts test tokens, so in production it would give the service away for free.
    // Staging and demos opt in explicitly; production never sets this.
    if (env.NODE_ENV === 'production' && env.BILLING_ALLOW_SIMULATED !== 'yes') {
      throw new Error('BILLING_PROVIDER=simulated is refused in production (set BILLING_ALLOW_SIMULATED=yes only for staging or demos)');
    }
    return new SimulatedProvider(db, env.BILLING_WEBHOOK_SECRET);
  }
  // Azul and Stripe adapters plug in here once there is a contract and test credentials.
  throw new Error(`Unknown BILLING_PROVIDER "${name}"`);
}

const fmtDate = (iso: string | number | null | undefined, locale = 'es-DO') => (typeof iso === 'string' ? new Date(iso).toLocaleDateString(locale, { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }) : '');
const fmtDateEn = (iso: string | number | null | undefined) => fmtDate(iso, 'en-US');
const money = (amount: unknown, currency: unknown) => (typeof amount === 'number' && typeof currency === 'string' ? formatMoney(amount, currency) : '');

// Short, plain notices in Spanish and English. They never carry card data (we never have it).
export function noticeEmail(n: Notice): { subject: string; text: string } {
  const d = n.data;
  switch (n.kind) {
    case 'payment_succeeded':
      return { subject: `Pago recibido · Factura ${d.invoice ?? ''} / Payment received`, text: `Recibimos tu pago de ${money(d.amount, d.currency)} por el plan ${d.plan ?? ''}. Tu factura es la ${d.invoice ?? ''} y está en el portal de facturación.\n\n---\n\nWe received your payment of ${money(d.amount, d.currency)}. Your invoice ${d.invoice ?? ''} is in the billing portal.` };
    case 'payment_failed':
      return { subject: 'No pudimos cobrar tu suscripción / We could not charge your subscription', text: `No pudimos cobrar ${money(d.amount, d.currency)}. Lo intentaremos otra vez el ${fmtDate(d.nextRetry)}. Para evitar la interrupción del servicio, actualiza tu método de pago en el portal de facturación.\n\n---\n\nWe could not charge ${money(d.amount, d.currency)}. We will try again on ${fmtDateEn(d.nextRetry)}. Update your payment method in the billing portal to avoid an interruption.` };
    case 'trial_ending':
      return { subject: 'Tu prueba gratis termina pronto / Your free trial ends soon', text: `Tu prueba gratis termina el ${fmtDate(d.trialEndsAt)}.${d.hasPaymentMethod ? ' Ese día haremos el primer cobro.' : ' Añade un método de pago en el portal de facturación para seguir usando el servicio.'}\n\n---\n\nYour free trial ends on ${fmtDateEn(d.trialEndsAt)}.${d.hasPaymentMethod ? ' We will make the first charge that day.' : ' Add a payment method in the billing portal to keep using the service.'}` };
    case 'subscription_canceled':
      return { subject: 'Tu suscripción fue cancelada / Your subscription was canceled', text: `${d.reason === 'payment_failed' ? 'No pudimos cobrar tu suscripción tras varios intentos, así que quedó cancelada.' : 'Tu suscripción quedó cancelada, como pediste.'} Puedes volver cuando quieras desde el portal de facturación.\n\n---\n\n${d.reason === 'payment_failed' ? 'We could not charge your subscription after several attempts, so it was canceled.' : 'Your subscription was canceled, as you asked.'} You can come back any time from the billing portal.` };
    case 'plan_changed':
      return { subject: `Cambio de plan: ${d.plan ?? ''} / Plan change`, text: `${d.effective === 'now' ? `Ya estás en el plan ${d.plan ?? ''}.${typeof d.charged === 'number' && d.charged > 0 ? ` Cobramos ${money(d.charged, d.currency)} por los días que quedan del periodo.` : ''}` : `Pasarás al plan ${d.plan ?? ''} el ${fmtDate(d.periodEnd)}, al renovar.`}\n\n---\n\n${d.effective === 'now' ? `You are now on the ${d.plan ?? ''} plan.` : `You will move to the ${d.plan ?? ''} plan at your next renewal.`}` };
  }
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
