import { describe, expect, it } from "vitest";
import { eurTotals, fxRatesFrom } from "./convert";
import { eurHintParts, eurNothingConverted, needsEurTotal } from "./display";

// Pure: which „Общо в EUR“ row and hint Наложен платеж and Начало show.
const rates = fxRatesFrom([{ date: "2026-12-08", currency: "HUF", perEur: 400 }]);
const keys = ["today"] as const;
const view = (rows: { currency: string; today: number }[]) => {
  const e = eurTotals(rows, keys, rates);
  const currencies = rows.map((r) => r.currency);
  return {
    e,
    show: needsEurTotal(currencies),
    hint: eurHintParts(e, currencies),
    dash: eurNothingConverted(e),
  };
};

describe("EUR total display rules", () => {
  it("EUR only: the row is hidden (also with the no-currency bucket, or EUR spelled in lower case)", () => {
    expect(view([{ currency: "EUR", today: 10 }]).show).toBe(false);
    expect(needsEurTotal(["EUR", "—"])).toBe(false);
    expect(needsEurTotal(["EUR", "eur"])).toBe(false);
  });

  it("EUR + BGN: shown, with the fixed BGN rate and no ECB date", () => {
    const v = view([
      { currency: "EUR", today: 10 },
      { currency: "BGN", today: 19.56 },
    ]);
    expect(v.show).toBe(true);
    expect(v.e.sums.today).toBe(20);
    expect(v.hint).toEqual([{ key: "bgnFixed" }]);
    expect(v.dash).toBe(false);
  });

  it("a currency without a rate is named; the ECB date of the rates used comes first", () => {
    const v = view([
      { currency: "HUF", today: 4000 },
      { currency: "PLN", today: 50 },
    ]);
    expect(v.show).toBe(true);
    expect(v.hint).toEqual([
      { key: "rateHint", params: { date: "2026-12-08" } },
      { key: "noRate", params: { currency: "PLN" } },
    ]);
    expect(v.e.sums.today).toBe(10);
    expect(v.dash).toBe(false);
    // Only currencies without a rate: nothing converted, the page shows "—" instead of 0,00 €.
    expect(view([{ currency: "PLN", today: 50 }]).dash).toBe(true);
  });

  it('"—" (no currency) with money: noCurrencyExcluded, never a missing currency', () => {
    const v = view([
      { currency: "HUF", today: 4000 },
      { currency: "—", today: 15 },
    ]);
    expect(v.hint).toEqual([
      { key: "rateHint", params: { date: "2026-12-08" } },
      { key: "noCurrencyExcluded" },
    ]);
    expect(v.e.missing).toEqual([]);
    expect(view([{ currency: "—", today: 15 }])).toMatchObject({ show: false, dash: true });
  });
});
