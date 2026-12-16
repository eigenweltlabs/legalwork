import { expect, test } from "bun:test";
import de from "../src/i18n/locales/de";
import en from "../src/i18n/locales/en";
import { BUILTIN_APPS } from "../src/react-app/domains/apps/builtin-apps";
import { DEFAULT_NAV_ORDER, DEFAULT_SHELL_CONFIG, isFixedNavKey } from "../src/react-app/shell/shell-config";

test("the default rail shows five actions", () => {
  expect(DEFAULT_NAV_ORDER.filter(key => DEFAULT_SHELL_CONFIG[key])).toEqual(["navHome", "navAssistant", "navFiles", "navWorkflows", "navBackOffice"]);
  expect(DEFAULT_SHELL_CONFIG.navStore).toBe(false);
});

test("LegalWork's apps are in the catalogue once, in rail order, described in both languages; the fixed entries are no apps", () => {
  expect(BUILTIN_APPS.map((entry) => entry.key)).toEqual(DEFAULT_NAV_ORDER.filter((key) => !isFixedNavKey(key) && key !== "navStore"));
  expect(BUILTIN_APPS.map((entry) => entry.key)).toEqual(["navAssistant", "navProjects", "navFiles", "navCalendar", "navTasks", "navScheduled", "navRecorder", "navWikis", "navEvaluations", "navTimeTracking", "navRequests"]);
  const english: Record<string, string> = en, german: Record<string, string> = de;
  for (const entry of BUILTIN_APPS) for (const key of [entry.labelKey, entry.descriptionKey]) {
    expect(english[key]).toBeTruthy();
    expect(german[key]).toBeTruthy();
  }
  expect(new Set(BUILTIN_APPS.map((entry) => entry.descriptionKey)).size).toBe(BUILTIN_APPS.length);
});
