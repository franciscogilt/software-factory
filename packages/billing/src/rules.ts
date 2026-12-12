// Pure billing rules: dates, proration, retries and limits. No database, no provider: easy to test exhaustively.

export type Interval = 'month' | 'year';
const DAY = 86_400_000;

// Adds one billing interval, keeping the day of month when possible (Jan 31 + 1 month = Feb 28/29, not Mar 3).
export function addInterval(date: Date, interval: Interval, anchorDay = date.getUTCDate()): Date {
  const d = new Date(date.getTime());
  const months = interval === 'month' ? 1 : 12;
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(anchorDay, lastDay));
  return target;
}

export const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY);

// Upgrade mid-period: the customer pays the difference for the days left, rounded to whole minor units.
// A downgrade (or same price) costs nothing now and takes effect at renewal.
export function prorateUpgrade(input: { oldPriceMinor: number; newPriceMinor: number; periodStart: Date; periodEnd: Date; now: Date }): number {
  const total = input.periodEnd.getTime() - input.periodStart.getTime();
  if (total <= 0 || input.newPriceMinor <= input.oldPriceMinor) return 0;
  const left = Math.min(Math.max(input.periodEnd.getTime() - input.now.getTime(), 0), total);
  return Math.round(((input.newPriceMinor - input.oldPriceMinor) * left) / total);
}

// Failed renewal: retries 1, 3 and 7 days after the first failure; if the third retry also fails, it is canceled.
// Each retry is scheduled from the failure just seen, so the gaps are 1, 2 and 4 days.
export const RETRY_DAYS = [1, 3, 7] as const;
export function nextRetryAt(failedAt: Date, failedAttempts: number): Date | null {
  const day = RETRY_DAYS[failedAttempts - 1];
  if (day === undefined) return null;
  return addDays(failedAt, day - (RETRY_DAYS[failedAttempts - 2] ?? 0));
}

export const TRIAL_NOTICE_DAYS = 3;
export const NEAR_LIMIT = 0.8;

export type LimitStatus = { allowed: boolean; limit: number | null; used: number; near: boolean };
// Missing limit = unlimited. "near" from 80% so the customer is warned before being blocked.
export function limitStatus(limit: number | undefined, used: number, increment = 1): LimitStatus {
  if (limit === undefined) return { allowed: true, limit: null, used, near: false };
  return { allowed: used + increment <= limit, limit, used, near: limit > 0 && (used + increment) / limit >= NEAR_LIMIT };
}

export function formatMoney(amountMinor: number, currency: string, locale = 'es-DO'): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountMinor / 100);
}

export const invoiceNumber = (seq: number) => `F-${String(seq).padStart(6, '0')}`;
// Month of a date in the product's time zone (APP_TIMEZONE), so monthly limits reset at local midnight, not UTC.
export function monthKey(d: Date, timeZone = 'UTC'): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(d);
  return `${parts.find((p) => p.type === 'year')!.value}-${parts.find((p) => p.type === 'month')!.value}`;
}
