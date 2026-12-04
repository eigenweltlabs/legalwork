import { describe, expect, test } from "bun:test";
import { AgentValueError } from "./registry";
import { asBoolean, asDate, asDateTime, asLinks, asMoney, asNumber, asText, asTextList, createRequest, pickChoice, pickChoices } from "./values";

const legalForms = [
  { value: "gmbh", label: "GmbH" },
  { value: "ag", label: "AG" },
  { value: "gmbh-co-kg", label: "GmbH & Co. KG" },
];

describe("what the assistant hands a control", () => {
  test("text takes text and plain values, and null empties it", () => {
    expect(asText("Musterstraße 1")).toBe("Musterstraße 1");
    expect(asText(12)).toBe("12");
    expect(asText(null)).toBe("");
    expect(() => asText({ a: 1 })).toThrow(AgentValueError);
  });

  test("a number is a number, never a guess at a format", () => {
    expect(asNumber(12.5)).toBe(12.5);
    expect(asNumber("42")).toBe(42);
    expect(asNumber("")).toBeNull();
    expect(() => asNumber("1.234,56")).toThrow("Takes a number");
    expect(() => asNumber(Number.NaN)).toThrow(AgentValueError);
  });

  test("yes/no takes true and false", () => {
    expect(asBoolean(true)).toBe(true);
    expect(asBoolean("no")).toBe(false);
    expect(() => asBoolean("maybe")).toThrow("Takes true or false");
  });

  test("a date is a real calendar date as YYYY-MM-DD", () => {
    expect(asDate("2026-03-31")).toBe("2026-03-31");
    expect(asDate(null)).toBeNull();
    expect(() => asDate("31.03.2026")).toThrow("YYYY-MM-DD");
    expect(() => asDate("2026-02-30")).toThrow("YYYY-MM-DD");
  });

  test("a date and time becomes a moment; one with a zone keeps it", () => {
    expect(asDateTime("2026-03-31T14:30:00Z")).toBe("2026-03-31T14:30:00.000Z");
    expect(asDateTime("2026-03-31 14:30")).toBe(new Date("2026-03-31T14:30").toISOString());
    expect(() => asDateTime("tomorrow")).toThrow("date and time");
  });

  test("an amount is a number in the control's currency, or names its own", () => {
    expect(asMoney(1250.5, "EUR")).toEqual({ amountMinor: 125050, currency: "EUR" });
    expect(asMoney({ amount: "99", currency: "chf" }, "EUR")).toEqual({ amountMinor: 9900, currency: "CHF" });
    expect(asMoney(null, "EUR")).toBeNull();
    expect(() => asMoney("a lot", "EUR")).toThrow("Takes an amount");
  });

  test("a choice is named by its value, its label, or the only label that holds the text", () => {
    expect(pickChoice("ag", legalForms).value).toBe("ag");
    expect(pickChoice("gmbh & co. kg", legalForms).value).toBe("gmbh-co-kg");
    expect(pickChoice("Co. KG", legalForms).value).toBe("gmbh-co-kg");
  });

  test("a text that fits several choices, or none, is answered with the choices", () => {
    expect(() => pickChoice("Gm", legalForms)).toThrow('fits several choices: "GmbH", "GmbH & Co. KG"');
    expect(() => pickChoice("Verein", legalForms)).toThrow('The choices are: "GmbH", "AG", "GmbH & Co. KG"');
    expect(() => pickChoice("Verein", [])).toThrow("nothing can be chosen here yet");
    const twins = [{ value: "a1", label: "Anna Berg" }, { value: "a2", label: "Anna Berg" }];
    expect(() => pickChoice("anna berg", twins)).toThrow('Give the value of one: "a1", "a2"');
    expect(pickChoice("a2", twins).value).toBe("a2");
  });

  test("a record picker's own search finds what the labels do not show", () => {
    const search = (text: string) => (text === "HRB 1234" ? [{ value: "c7", label: "Acme GmbH" }] : []);
    expect(pickChoice("HRB 1234", [{ value: "c7", label: "Acme GmbH" }], search).value).toBe("c7");
  });

  test("several choices come as a list, each once", () => {
    expect(pickChoices(["AG", "ag", "GmbH"], legalForms).map((choice) => choice.value)).toEqual(["ag", "gmbh"]);
    expect(pickChoices(null, legalForms)).toEqual([]);
  });

  test("lists of texts and of links", () => {
    expect(asTextList(["a", 2])).toEqual(["a", "2"]);
    expect(asLinks(["https://example.com", { label: "Register", url: "https://example.org" }])).toEqual([
      { label: "https://example.com", url: "https://example.com" },
      { label: "Register", url: "https://example.org" },
    ]);
    expect(() => asLinks([{ label: "no address" }])).toThrow("list of links");
  });

  test("{ create } asks for a new record of that name", () => {
    expect(createRequest({ create: " Acme GmbH " })).toBe("Acme GmbH");
    expect(createRequest("Acme GmbH")).toBeNull();
    expect(createRequest({ create: "" })).toBeNull();
  });
});
