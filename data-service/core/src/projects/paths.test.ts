import { describe, expect, it } from "vitest";

import { fileCategory, normalizeProjectPath, pathKey, scopeAllows } from "./wire.ts";

const scope = { calendar: true, documents: true, notes: false, tasks: true, recordings: true, metadata: true, reviews: false };

describe("project paths", () => {
  it("calendar-only scope carries exact attachments, including an attached note", () => {
    const only = { ...scope, documents: false, notes: false, recordings: false };
    const attached = new Set([pathKey("Order.pdf"), pathKey("Notes/Service.md")]);
    expect(scopeAllows(only, "Order.pdf", undefined, attached)).toBe(true);
    expect(scopeAllows(only, "Notes/Service.md", undefined, attached)).toBe(true);
    expect(scopeAllows(only, "Unrelated.pdf", undefined, attached)).toBe(false);
    expect(scopeAllows({ ...only, calendar: false }, "Order.pdf", undefined, attached)).toBe(false);
  });
  it("accepts ordinary relative paths, normalised to NFC", () => {
    expect(normalizeProjectPath("Schriftsätze/Klage.pdf")).toBe("Schriftsätze/Klage.pdf");
    expect(normalizeProjectPath("Schriftsätze/Klage.pdf")).toBe("Schriftsätze/Klage.pdf");
  });

  it("refuses traversal, absolute, hidden and malformed paths", () => {
    for (const path of ["", "/etc/passwd", "a/../b", "a//b", "./a", ".legalwork/project.json", "a/.git/x", "a\\b", "a\u0000b"]) {
      expect(normalizeProjectPath(path)).toBeNull();
    }
  });

  it("accepts LegalWork's review data, and no other hidden path", () => {
    const review = "7a1f3c2e-5b4d-4e6f-8a9b-0c1d2e3f4a5b";
    const run = "0f9e8d7c-6b5a-4c3d-9e1f-2a3b4c5d6e7f";
    expect(normalizeProjectPath(`.legalwork/reviews/${review}.json`)).toBe(`.legalwork/reviews/${review}.json`);
    expect(normalizeProjectPath(`.legalwork/reviews/history/${review}-${run}.json`)).toBe(`.legalwork/reviews/history/${review}-${run}.json`);
    expect(fileCategory(`.legalwork/reviews/${review}.json`)).toBe("reviews");
    expect(fileCategory(`.legalwork/reviews/history/${review}-${run}.json`)).toBe("reviews");
    for (const path of [".legalwork/reviews/notes.json", `.legalwork/reviews/../${review}.json`, `.legalwork/reviews/${review}.json/x`, `Akte/.legalwork/reviews/${review}.json`]) {
      expect(normalizeProjectPath(path)).toBeNull();
    }
  });

  it("with reviews shared and documents not, carries a document only while a review reviews it", () => {
    const reviewsOnly = { ...scope, calendar: true, documents: false, reviews: true };
    const reviewed = new Set([pathKey("Verträge/Kaufvertrag.pdf")]);
    expect(scopeAllows(reviewsOnly, "Verträge/KAUFVERTRAG.pdf", reviewed)).toBe(true);
    expect(scopeAllows(reviewsOnly, "Verträge/Entwurf.pdf", reviewed)).toBe(false);
    expect(scopeAllows(reviewsOnly, ".legalwork/reviews/7a1f3c2e-5b4d-4e6f-8a9b-0c1d2e3f4a5b.json")).toBe(true);
    expect(scopeAllows(scope, ".legalwork/reviews/7a1f3c2e-5b4d-4e6f-8a9b-0c1d2e3f4a5b.json")).toBe(false);
    expect(scopeAllows({ ...reviewsOnly, reviews: false }, "Verträge/Kaufvertrag.pdf", reviewed)).toBe(false);
  });

  it("keys paths without case", () => {
    expect(pathKey("Notes/Termin.MD")).toBe(pathKey("notes/termin.md"));
  });

  it("files a path under its top folder", () => {
    expect(fileCategory("Notes/Termin.md")).toBe("notes");
    expect(fileCategory("recordings/2026-09-25-call/audio.webm")).toBe("recordings");
    expect(fileCategory("Notes.pdf")).toBe("documents");
    expect(scopeAllows(scope, "Notes/Termin.md")).toBe(false);
    expect(scopeAllows(scope, "Akte/Notes/x.md")).toBe(true);
  });
});
