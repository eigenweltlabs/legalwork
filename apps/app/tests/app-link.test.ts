import { describe, expect, test } from "bun:test";
import { backOfficeRecordUrl } from "@legalwork/types/back-office";
import { appLinkDestination, parseAppLink } from "../src/lib/app-link";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

describe("app links in help answers", () => {
  test("every app link shipped in the manual resolves to a real router destination", async () => {
    const root = new URL("../../../", import.meta.url);
    const router = await readFile(new URL("apps/app/src/react-app/shell/app-root.tsx", root), "utf8");
    const routes = [...router.matchAll(/\bpath="([^"]+)"/g)].map(match => match[1]);
    const docs = new URL("docs/user-guide/", root);
    let count = 0;
    for (const name of await readdir(docs)) {
      if (!name.endsWith(".md")) continue;
      for (const match of (await readFile(new URL(name, docs), "utf8")).matchAll(/\]\((legalwork:\/\/[^)]+)\)/g)) {
        const route = parseAppLink(match[1]);
        expect(route).not.toBeNull();
        expect(routes.some(path => path === route || path.endsWith("/*") && (route === path.slice(0, -2) || route?.startsWith(path.slice(0, -1))))).toBe(true);
        count++;
      }
    }
    expect(count).toBeGreaterThan(20);
  });
  test("opens the intended settings section and preserves project context", () => {
    expect(parseAppLink("legalwork://app/settings")).toBe("/settings/general");
    expect(appLinkDestination("legalwork://app/settings/extensions/mcp", "/workspace/matter-1/session/chat-2"))
      .toBe("/workspace/matter-1/settings/extensions/mcp");
    expect(appLinkDestination("legalwork://app/settings/recorder", "/home")).toBe("/settings/recorder");
    expect(appLinkDestination("legalwork://app/calendar", "/workspace/matter-1/session/chat-2")).toBe("/calendar");
    expect(parseAppLink("legalwork://app/settings/workflows")).toBe("/settings/workflows");
    expect(appLinkDestination("legalwork://app/settings/workflows/skills", "/workspace/matter-1/session/chat-2"))
      .toBe("/workspace/matter-1/settings/workflows/skills");
    expect(appLinkDestination("legalwork://app/settings/workflows/prompts", "/home")).toBe("/settings/workflows/prompts");
  });

  test("record citations resolve built-in, custom and archived records", () => {
    const id = "12345678-1234-4234-8234-123456789abc";
    for (const objectId of ["matters", "people", "companies", "custom_claims"]) {
      const record = { objectId, id };
      expect(appLinkDestination(backOfficeRecordUrl(record), "/workspace/project/session/chat"))
        .toBe(`/back-office/${objectId}?record=${id}`);
      expect(parseAppLink(backOfficeRecordUrl({ ...record, archivedAt: "2026-01-01T00:00:00Z" })))
        .toBe(`/back-office/${objectId}?record=${id}&archived=true`);
    }
    for (const href of [
      `legalwork://app/back-office/../settings?record=${id}`,
      `legalwork://app/back-office/%2e%2e?record=${id}`,
      `legalwork://app/back-office/matters?record=${id}&delete=true`,
      "legalwork://app/back-office/matters?record=invalid",
    ]) expect(parseAppLink(href)).toBeNull();
  });

  test("chat citations open or retarget Back Office in the originating workspace", () => {
    const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/back-office-chat-link.tsx", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  });

  test("only routes to supported app pages, with no actions or external targets", () => {
    for (const href of [
      "https://app/settings", "legalwork://other/settings", "legalwork://app.evil/settings",
      "legalwork://user@app/settings", "legalwork://app/settings/../account", "legalwork://app/settings/%2e%2e/account",
      "legalwork://app/settings?connect=outlook", "legalwork://app/settings#script", "legalwork://app/settings/reset",
      "legalwork://app/settings/ai/delete", "legalwork://app/calendar/delete", "javascript:alert(1)",
      "legalwork://app/settings/workflows/delete", "legalwork://app/settings/workflows/skills/delete",
    ]) expect(parseAppLink(href)).toBeNull();
  });
});
