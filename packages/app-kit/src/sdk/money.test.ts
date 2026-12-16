import { describe, expect, test } from "bun:test";
import { BackOfficeMoneySchema, backOfficeMajorAmount, backOfficeMoneyFromMajor } from "@legalwork/types/back-office";
import { currencyDigits, formatMoneyIn, isMoney, money, moneyAmount } from "./money";

// money() and moneyAmount() repeat Back Office's own functions without zod; these hold them to the real ones.
const AMOUNTS = [0, 1, 12.5, 1250.5, 0.01, 0.015, 0.1234, 1.2345, 999999.99, -3.5, -0.005, 1234.567, 7.0005, 42];
const CURRENCIES = ["EUR", "USD", "CHF", "GBP", "JPY", "KRW", "KWD", "BHD", "TND", "CLF", "UYW"];

describe("money", () => {
  for (const currency of CURRENCIES) {
    test(`${currency}: the same value Back Office builds, and one it accepts`, () => {
      for (const amount of AMOUNTS) {
        const ours = money(amount, currency);
        expect([amount, ours]).toEqual([amount, backOfficeMoneyFromMajor(amount, currency)]);
        expect(BackOfficeMoneySchema.safeParse(ours).success).toBe(true);
      }
    });
  }

  test("an exact amount is carried only where the cents cannot hold it", () => {
    expect(money(1.5, "KWD")).toEqual({ amountMinor: 150, currency: "KWD" });
    const exact: unknown = money(1.234, "KWD");
    expect(exact).toEqual({ amountMinor: 123, currency: "KWD", exactAmount: { amountMinor: 1234, minorUnitScale: 1000 } });
    expect(money(12.5)).toEqual({ amountMinor: 1250, currency: "EUR" });
  });

  test("a lower-case currency code is written as Back Office stores it", () => {
    expect(money(10, "eur")).toEqual({ amountMinor: 1000, currency: "EUR" });
  });

  test("an unknown currency is refused", () => {
    expect(() => money(1, "EURO")).toThrow();
  });
});

describe("moneyAmount", () => {
  test("the major amount Back Office reads, with and without an exact amount", () => {
    for (const currency of CURRENCIES)
      for (const amount of AMOUNTS) {
        const value = backOfficeMoneyFromMajor(amount, currency);
        expect([currency, amount, moneyAmount(value)]).toEqual([currency, amount, backOfficeMajorAmount(value)]);
      }
  });

  test("nothing is 0; a malformed exact amount falls back to the cents", () => {
    expect(moneyAmount(null)).toBe(0);
    expect(moneyAmount(undefined)).toBe(0);
    expect(moneyAmount(JSON.parse('{ "amountMinor": 250, "currency": "EUR", "exactAmount": "no" }'))).toBe(2.5);
  });
});

describe("formatting", () => {
  test("in the locale, with the currency's digits", () => {
    expect(formatMoneyIn("de-DE", money(1250.5))).toBe("1.250,50 €");
    expect(formatMoneyIn("en-US", money(1250.5, "USD"))).toBe("$1,250.50");
    expect(formatMoneyIn("en-US", money(1.234, "KWD"))).toBe("KWD 1.234");
    expect(formatMoneyIn("de-DE", null)).toBe("");
  });

  test("currencyDigits and isMoney", () => {
    expect([currencyDigits("EUR"), currencyDigits("JPY"), currencyDigits("KWD"), currencyDigits("nope")]).toEqual([2, 0, 3, 2]);
    expect(isMoney(money(1))).toBe(true);
    expect(isMoney({ amountMinor: "1", currency: "EUR" })).toBe(false);
    expect(isMoney(["EUR"])).toBe(false);
  });
});
