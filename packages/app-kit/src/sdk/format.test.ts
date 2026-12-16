import { describe, expect, test } from "bun:test";
import { money } from "./money";
import { cn, formatDateIn, parseDateValue, recordName } from "./format";

describe("dates", () => {
  test("a date field's day is the same calendar day everywhere", () => {
    const parsed = parseDateValue("2026-03-02");
    expect(parsed?.dateOnly).toBe(true);
    expect([parsed?.date.getFullYear(), parsed?.date.getMonth(), parsed?.date.getDate()]).toEqual([2026, 2, 2]);
    expect(parseDateValue("2026-03-02T10:00:00.000Z")?.dateOnly).toBe(false);
    expect(parseDateValue("soon")).toBeNull();
  });

  test("formatted in the locale", () => {
    expect(formatDateIn("de-DE", "2026-03-02")).toBe("2. März 2026");
    expect(formatDateIn("en-US", "2026-03-02")).toBe("Mar 2, 2026");
    // A date field asked for as date-time has no time to show.
    expect(formatDateIn("en-US", "2026-03-02", "datetime")).toBe("Mar 2, 2026");
    expect(formatDateIn("en-US", "2026-03-02T10:05:00.000Z", "datetime")).toMatch(/^Mar 2, 2026\D+\d\d:05 (AM|PM)$/);
  });

  test("relative to now", () => {
    const now = new Date(2026, 2, 10, 12, 0, 0);
    expect(formatDateIn("en", "2026-03-10", "relative", now)).toBe("today");
    expect(formatDateIn("en", "2026-03-11", "relative", now)).toBe("tomorrow");
    expect(formatDateIn("de", "2026-03-07", "relative", now)).toBe("vor 3 Tagen");
    expect(formatDateIn("en", "2026-05-10", "relative", now)).toBe("in 2 months");
    expect(formatDateIn("en", new Date(2026, 2, 10, 11, 30).toISOString(), "relative", now)).toBe("30 minutes ago");
  });

  test("nothing is empty; what is no date stays as it is", () => {
    expect(formatDateIn("en", null)).toBe("");
    expect(formatDateIn("en", "next week")).toBe("next week");
  });
});

describe("helpers", () => {
  test("recordName", () => {
    expect(recordName({ id: "1", objectId: "o", values: { name: "Alpha" }, createdAt: "", updatedAt: "", archived: false, ownerId: "u" })).toBe("Alpha");
    expect(recordName({ id: "1", objectId: "o", values: { name: money(1) }, createdAt: "", updatedAt: "", archived: false, ownerId: "u" })).toBe("");
    expect(recordName(null)).toBe("");
  });

  test("cn joins and resolves conflicting classes, the theme's colours included", () => {
    expect(cn("px-2", false, null, undefined, "px-4")).toBe("px-4");
    expect(cn("text-muted-foreground text-sm", "text-foreground")).toBe("text-sm text-foreground");
  });
});
