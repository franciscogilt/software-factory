// Texts that billing writes into data (payment and invoice descriptions), per locale. No interface text lives in code.
export type Locale = 'es' | 'en';
const MESSAGES = {
  es: { firstPeriod: (plan: string) => `${plan}: primer periodo`, renewal: (plan: string) => `${plan}: renovación`, upgrade: (plan: string) => `Cambio a ${plan} (prorrateado)` },
  en: { firstPeriod: (plan: string) => `${plan}: first period`, renewal: (plan: string) => `${plan}: renewal`, upgrade: (plan: string) => `Upgrade to ${plan} (prorated)` },
} satisfies Record<Locale, Record<string, (plan: string) => string>>;
export const billingText = (locale: Locale = 'es') => MESSAGES[locale] ?? MESSAGES.es;
