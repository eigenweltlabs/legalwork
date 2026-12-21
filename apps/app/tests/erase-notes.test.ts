import { afterEach, expect, test } from "bun:test";
import { LegalworkServerError } from "../src/app/lib/legalwork-server";
import { setLocale } from "../src/i18n";
import { eraseFailure, eraseHint } from "../src/react-app/domains/back-office/erase-texts";
import { followRenamedNote, noteErased } from "../src/react-app/domains/session/artifacts/note-save";
import { usePanelTabStore } from "../src/react-app/domains/session/panel/panel-tab-store";

afterEach(() => setLocale("en"));

test("Erase says per kind what it deletes, and this computer's refusals are in the user's language", () => {
  setLocale("de");
  expect(eraseHint("notes")).toContain("Notes-Ordner");
  expect(eraseHint("reviews")).toContain("frühere Läufe");
  expect(eraseHint("calendarEntries")).not.toContain("Notizen");
  expect(eraseHint("tasks")).toContain("Notizen");
  expect(eraseFailure(new LegalworkServerError(409, "back_office_erase_running", "Stop the Tabular Review before erasing it."))).toBe("Stoppen Sie das Tabular Review, bevor Sie es endgültig löschen.");
  expect(eraseFailure(new LegalworkServerError(409, "back_office_erase_firm_copy", "This item belongs to your firm's directory."))).toContain("Verzeichnis Ihrer Kanzlei");
  expect(eraseFailure(new LegalworkServerError(409, "conflict", "The firm's own words."))).toBe("The firm's own words.");
});

test("a save the server refused as erased is told apart; a note the server wrote under its new name takes its tab along", () => {
  expect(noteErased(new LegalworkServerError(409, "note_erased", "This note was erased."))).toBe(true);
  expect(noteErased(new LegalworkServerError(409, "conflict", "File changed since it was loaded"))).toBe(false);
  const store = usePanelTabStore.getState();
  store.openTab("session-a", { id: "file:notes/termin.md", type: "artifact", label: "Termin.md", preview: "markdown", value: "Notes/Termin.md" });
  expect(followRenamedNote("Notes/Termin.md", "Notes/Termin.md")).toBe(false);
  expect(followRenamedNote("Notes/Termin.md", "Notes/Termin (2).md")).toBe(true);
  const tabs = usePanelTabStore.getState().sessions["session-a"]?.tabs ?? [];
  expect(tabs.map(tab => tab.type === "artifact" ? [tab.id, tab.value, tab.label] : [])).toEqual([["file:notes/termin (2).md", "Notes/Termin (2).md", "Termin (2).md"]]);
});
