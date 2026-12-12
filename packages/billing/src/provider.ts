// The payment provider interface. Products talk to this, never to Azul or Stripe directly, so the provider can change.
import { createHmac, timingSafeEqual } from 'node:crypto';

export type ChargeInput = {
  idempotencyKey: string; // the provider must return the same result for the same key, never charge twice
  amountMinor: number;
  currency: string;
  paymentMethodRef: string; // a token from the provider's hosted form: card numbers never reach our servers
  description: string;
};

export type ChargeResult = { status: 'succeeded' | 'failed'; providerRef: string; failureCode?: string };

export type ProviderCharge = { providerRef: string; idempotencyKey: string; amountMinor: number; currency: string; status: 'succeeded' | 'failed' };

export type ProviderEvent = { id: string; type: 'charge.succeeded' | 'charge.failed' | 'charge.refunded'; providerRef: string; idempotencyKey: string };

export interface PaymentProvider {
  readonly name: string;
  // Throws on network or provider errors: the payment stays pending and is retried with the same key.
  charge(input: ChargeInput): Promise<ChargeResult>;
  // Everything the provider charged since a date, for the daily reconciliation.
  listCharges(since: Date): Promise<ProviderCharge[]>;
  // Returns the event only if the signature is valid; null otherwise.
  verifyWebhook(rawBody: string, signature: string): ProviderEvent | null;
  // The exact format of this provider's payment tokens (an allowlist): anything else, a card number included, is refused.
  isValidToken(ref: string): boolean;
}

export class ProviderError extends Error {}

// HMAC-SHA256 webhook signatures, compared in constant time.
export function signPayload(secret: string, rawBody: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifySignature(secret: string, rawBody: string, signature: string): boolean {
  const expected = Buffer.from(signPayload(secret, rawBody), 'hex');
  const given = Buffer.from(/^[0-9a-f]{64}$/.test(signature) ? signature : '', 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
