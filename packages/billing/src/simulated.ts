// Simulated provider: behaves like a real one (idempotent, can decline, can fail on the network, signs webhooks)
// so the whole billing flow can be built, tested and demoed before any contract with Azul or Stripe exists.
import { simulatedCharges, type AnyPgDb } from '@factory/db';
import { randomUUID } from 'node:crypto';
import { eq, gte } from 'drizzle-orm';
import { ProviderError, signPayload, verifySignature, type ChargeInput, type ChargeResult, type PaymentProvider, type ProviderCharge, type ProviderEvent } from './provider';

// Test tokens, like a real provider's test cards.
export const SIM_TOKENS = {
  ok: 'sim_ok',
  decline: 'sim_decline',
  insufficient: 'sim_insufficient',
  networkError: 'sim_error',
} as const;

export class SimulatedProvider implements PaymentProvider {
  readonly name = 'simulated';
  constructor(private readonly db: AnyPgDb, private readonly webhookSecret: string) {}

  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) throw new ProviderError('invalid amount');
    // Same key, same answer: a retry after a timeout must not create a second charge.
    const [existing] = await this.db.select().from(simulatedCharges).where(eq(simulatedCharges.idempotencyKey, input.idempotencyKey));
    if (existing) return { status: existing.status as 'succeeded' | 'failed', providerRef: existing.ref, ...(existing.failureCode ? { failureCode: existing.failureCode } : {}) };
    if (input.paymentMethodRef === SIM_TOKENS.networkError) throw new ProviderError('simulated network error');
    const failureCode = input.paymentMethodRef === SIM_TOKENS.decline ? 'card_declined' : input.paymentMethodRef === SIM_TOKENS.insufficient ? 'insufficient_funds' : input.paymentMethodRef === SIM_TOKENS.ok ? null : 'invalid_payment_method';
    const ref = `simch_${randomUUID()}`;
    const status = failureCode ? 'failed' : 'succeeded';
    const inserted = await this.db
      .insert(simulatedCharges)
      .values({ ref, idempotencyKey: input.idempotencyKey, amountMinor: input.amountMinor, currency: input.currency, status, failureCode })
      .onConflictDoNothing({ target: simulatedCharges.idempotencyKey })
      .returning();
    if (inserted.length === 0) return this.charge(input); // lost a race with the same key: return the winner's result
    return { status, providerRef: ref, ...(failureCode ? { failureCode } : {}) };
  }

  isValidToken(ref: string): boolean {
    return /^sim_[a-z]{2,20}$/.test(ref);
  }

  async listCharges(since: Date): Promise<ProviderCharge[]> {
    const rows = await this.db.select().from(simulatedCharges).where(gte(simulatedCharges.createdAt, since));
    return rows.map((r) => ({ providerRef: r.ref, idempotencyKey: r.idempotencyKey, amountMinor: r.amountMinor, currency: r.currency, status: r.status as 'succeeded' | 'failed' }));
  }

  verifyWebhook(rawBody: string, signature: string): ProviderEvent | null {
    if (!verifySignature(this.webhookSecret, rawBody, signature)) return null;
    try {
      const e = JSON.parse(rawBody) as Partial<ProviderEvent>;
      const types = ['charge.succeeded', 'charge.failed', 'charge.refunded'];
      if (typeof e.id !== 'string' || !types.includes(e.type ?? '') || typeof e.providerRef !== 'string' || typeof e.idempotencyKey !== 'string') return null;
      return e as ProviderEvent;
    } catch {
      return null;
    }
  }

  // For tests and demos: what the provider would POST to the webhook endpoint.
  signedEvent(event: ProviderEvent): { body: string; signature: string } {
    const body = JSON.stringify(event);
    return { body, signature: signPayload(this.webhookSecret, body) };
  }
}
