import { isCurrencyCode, type EurTotals } from "./convert";

/**
 * How an „Общо в EUR“ row is shown (Наложен платеж and Начало use the same rules). Pure: returns i18n keys under
 * `cod.eur.*` and their params; the page translates them and formats the date.
 */

export type EurHintPart =
  | { key: "rateHint"; params: { date: string } }
  | { key: "bgnFixed" }
  | { key: "noRate"; params: { currency: string } }
  | { key: "noCurrencyExcluded" };

const upper = (c: string) => c.trim().toUpperCase();

/** The row is shown only when a real currency other than EUR is listed (the "—" no-currency bucket never counts). */
export function needsEurTotal(currencies: readonly string[]): boolean {
  const real = currencies.filter(isCurrencyCode).map(upper);
  return new Set(real).size > 1 || real.some((c) => c !== "EUR");
}

/**
 * The hint under the row, in order: ECB rate date (YYYY-MM-DD, for the page to format), the fixed BGN rate when BGN
 * is listed, one part per currency without a rate, and the no-currency bucket when it holds money.
 */
export function eurHintParts(
  e: Pick<EurTotals<string>, "rateDate" | "missing" | "noCurrency">,
  currencies: readonly string[],
): EurHintPart[] {
  return [
    ...(e.rateDate ? [{ key: "rateHint" as const, params: { date: e.rateDate } }] : []),
    ...(currencies.some((c) => upper(c) === "BGN") ? [{ key: "bgnFixed" as const }] : []),
    ...e.missing.map((currency) => ({ key: "noRate" as const, params: { currency } })),
    ...(e.noCurrency ? [{ key: "noCurrencyExcluded" as const }] : []),
  ];
}

/** Nothing could be converted (only currencies without a rate / no currency): show "—", not a misleading 0,00 €. */
export function eurNothingConverted(
  e: Pick<EurTotals<string>, "included" | "missing" | "noCurrency">,
): boolean {
  return !e.included && (e.missing.length > 0 || e.noCurrency);
}
