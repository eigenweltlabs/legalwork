import { describe, expect, test } from "bun:test";
import { APP_KIT_EXPORTS, KIT_ENTRIES, KIT_ICONS, KIT_TYPES, nearestKitExports } from "./catalog";
import { ICONS } from "./components/icon";
import * as kit from "./index";

describe("@legalwork/app-kit against its catalog", () => {
  test("exports exactly the catalog's names", () => {
    expect(Object.keys(kit).sort()).toEqual([...APP_KIT_EXPORTS].sort());
  });

  test("every export is what its kind says", () => {
    const values: Record<string, unknown> = { ...kit };
    for (const entry of KIT_ENTRIES) {
      const value = values[entry.name];
      if (entry.kind === "data") expect(value === null || ["object", "function"].includes(typeof value)).toBe(true);
      else expect(typeof value).toBe("function");
    }
  });

  test("the icon map holds exactly the catalog's icons", () => {
    expect(Object.keys(ICONS).sort()).toEqual([...KIT_ICONS].sort());
  });

  test("every type the catalog shows is exported as a type", async () => {
    const declared = [...KIT_TYPES.matchAll(/^type (\w+)/gm)].map((match) => match[1]);
    const index = await Bun.file(new URL("./index.ts", import.meta.url)).text();
    const exported = /export type \{([^}]*)\}/.exec(index)?.[1]?.split(",").map((name) => name.trim()).filter(Boolean) ?? [];
    expect(declared.length).toBeGreaterThan(10);
    for (const name of declared) expect(exported).toContain(name);
  });

  test("nearestKitExports suggests the intended name", () => {
    expect(nearestKitExports("useRecrods")).toContain("useRecords");
    expect(nearestKitExports("Butten")).toContain("Button");
  });
});
