// Customer-facing billing notice texts, one dictionary per language. Code never hardcodes these sentences: add a
// language here and noticeEmail picks it up. They never carry card data (we never have it).
import { formatMoney, type Notice } from '@factory/billing';

export type NoticeLocale = 'es' | 'en';
type Data = Notice['data'];
type Value = Data[string] | undefined;
type Text = { subject: string; body: string };
type Dictionary = { [K in Notice['kind']]: (d: Data, f: Formatters) => Text };
type Formatters = { date: (iso: Value) => string; money: (amount: Value, currency: Value) => string; plan: string };

const dateIn = (locale: string) => (iso: Value) => (typeof iso === 'string' ? new Date(iso).toLocaleDateString(locale, { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }) : '');
const money = (amount: Value, currency: Value) => (typeof amount === 'number' && typeof currency === 'string' ? formatMoney(amount, currency) : '');

const es: Dictionary = {
  payment_succeeded: (d, f) => ({ subject: `Pago recibido · Factura ${d.invoice ?? ''}`, body: `Recibimos tu pago de ${f.money(d.amount, d.currency)} por el plan ${f.plan}. Tu factura es la ${d.invoice ?? ''} y está en el portal de facturación.` }),
  payment_failed: (d, f) => ({ subject: 'No pudimos cobrar tu suscripción', body: `No pudimos cobrar ${f.money(d.amount, d.currency)}. Lo intentaremos otra vez el ${f.date(d.nextRetry)}. Para evitar la interrupción del servicio, actualiza tu método de pago en el portal de facturación.` }),
  trial_ending: (d, f) => ({ subject: 'Tu prueba gratis termina pronto', body: `Tu prueba gratis termina el ${f.date(d.trialEndsAt)}.${d.hasPaymentMethod ? ' Ese día haremos el primer cobro.' : ' Añade un método de pago en el portal de facturación para seguir usando el servicio.'}` }),
  subscription_canceled: (d) => ({
    subject: 'Tu suscripción fue cancelada',
    body: `${d.reason === 'payment_failed' ? 'No pudimos cobrar tu suscripción tras varios intentos, así que quedó cancelada.' : d.reason === 'trial_ended' ? 'Tu prueba gratis terminó y no había un método de pago, así que la suscripción quedó cancelada.' : 'Tu suscripción quedó cancelada, como pediste.'} Puedes volver cuando quieras desde el portal de facturación.`,
  }),
  plan_changed: (d, f) => ({
    subject: `Cambio de plan: ${f.plan}`,
    body: d.effective === 'now' ? `Ya estás en el plan ${f.plan}.${typeof d.charged === 'number' && d.charged > 0 ? ` Cobramos ${f.money(d.charged, d.currency)} por los días que quedan del periodo.` : ''}` : `Pasarás al plan ${f.plan} el ${f.date(d.periodEnd)}, al renovar.`,
  }),
};

const en: Dictionary = {
  payment_succeeded: (d, f) => ({ subject: `Payment received · Invoice ${d.invoice ?? ''}`, body: `We received your payment of ${f.money(d.amount, d.currency)} for the ${f.plan} plan. Your invoice ${d.invoice ?? ''} is in the billing portal.` }),
  payment_failed: (d, f) => ({ subject: 'We could not charge your subscription', body: `We could not charge ${f.money(d.amount, d.currency)}. We will try again on ${f.date(d.nextRetry)}. Update your payment method in the billing portal to avoid an interruption.` }),
  trial_ending: (d, f) => ({ subject: 'Your free trial ends soon', body: `Your free trial ends on ${f.date(d.trialEndsAt)}.${d.hasPaymentMethod ? ' We will make the first charge that day.' : ' Add a payment method in the billing portal to keep using the service.'}` }),
  subscription_canceled: (d) => ({
    subject: 'Your subscription was canceled',
    body: `${d.reason === 'payment_failed' ? 'We could not charge your subscription after several attempts, so it was canceled.' : d.reason === 'trial_ended' ? 'Your free trial ended with no payment method, so the subscription was canceled.' : 'Your subscription was canceled, as you asked.'} You can come back any time from the billing portal.`,
  }),
  plan_changed: (d, f) => ({
    subject: `Plan change: ${f.plan}`,
    body: d.effective === 'now' ? `You are now on the ${f.plan} plan.${typeof d.charged === 'number' && d.charged > 0 ? ` We charged ${f.money(d.charged, d.currency)} for the rest of the period.` : ''}` : `You will move to the ${f.plan} plan on ${f.date(d.periodEnd)}, at your next renewal.`,
  }),
};

export const NOTICE_MESSAGES: Record<NoticeLocale, { dictionary: Dictionary; dateLocale: string }> = {
  es: { dictionary: es, dateLocale: 'es-DO' },
  en: { dictionary: en, dateLocale: 'en-US' },
};

export function noticeText(n: Notice, locale: NoticeLocale): Text {
  const { dictionary, dateLocale } = NOTICE_MESSAGES[locale];
  return dictionary[n.kind](n.data, { date: dateIn(dateLocale), money, plan: String(n.data.plan ?? '') });
}
