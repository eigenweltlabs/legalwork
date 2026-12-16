import { describe, expect, test } from "bun:test";

import { documentTextPage } from "../src/word-addin/word-document-tools";

describe("documentTextPage", () => {
  test("a short document comes back whole, as before", () => {
    expect(documentTextPage("Short contract.", {})).toEqual({ offset: 0, next_offset: null, truncated: false, text: "Short contract." });
  });

  test("following next_offset reads a long document completely, without gaps or overlap", () => {
    const text = Array.from({ length: 300 }, (_, page) => `Page ${page + 1}. ${"x".repeat(2_650)}\n`).join("");
    const pages: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = documentTextPage(text, { offset, max_chars: 200_000 });
      expect(page.offset).toBe(offset);
      pages.push(page.text);
      offset = page.next_offset;
    }
    expect(pages.length).toBe(Math.ceil(text.length / 200_000));
    expect(pages.join("")).toBe(text);
    expect(pages.at(-1)).toContain("Page 300.");
  });

  test("defaults to 30,000 characters and clamps page size and offset", () => {
    const text = "a".repeat(250_000);
    expect(documentTextPage(text, {}).text.length).toBe(30_000);
    expect(documentTextPage(text, {}).next_offset).toBe(30_000);
    expect(documentTextPage(text, { max_chars: 10 }).text.length).toBe(1_000);
    expect(documentTextPage(text, { max_chars: 900_000 }).text.length).toBe(200_000);
    expect(documentTextPage(text, { offset: -5 }).offset).toBe(0);
    expect(documentTextPage(text, { offset: 999_999 })).toEqual({ offset: 250_000, next_offset: null, truncated: false, text: "" });
  });
});
