import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

const pg = vi.hoisted(() => ({ clients: [] as EventEmitter[] }));
vi.mock("pg", async () => {
  const { EventEmitter } = await import("node:events");
  class Client extends EventEmitter {
    constructor() {
      super();
      pg.clients.push(this);
    }
    async connect() {}
    async query() {}
    async end() {}
  }
  return { Client };
});

import { subscribeToSyncPokes, type PokeKind } from "./events.ts";

it("passes a policy change to the firm's machines only, and ignores kinds it does not know", async () => {
  const firm: PokeKind[] = [];
  const other: PokeKind[] = [];
  subscribeToSyncPokes("org_firm", (kind) => firm.push(kind));
  subscribeToSyncPokes("org_other", (kind) => other.push(kind));
  await vi.waitFor(() => expect(firm).toEqual(["resync"]));
  const notify = (payload: unknown) => pg.clients[0].emit("notification", { channel: "eigenwelt_sync", payload: JSON.stringify(payload) });
  notify({ org: "org_firm", kind: "policy" });
  notify({ org: "org_firm", kind: "invoices" });
  notify({ org: "org_firm", kind: "projects" });
  notify({ org: "org_firm", kind: "wikis" });
  notify({ org: "org_firm", kind: "hub" });
  expect(firm).toEqual(["resync", "policy", "projects", "wikis", "hub"]);
  expect(other).toEqual(["resync"]);
});

it("passes the desktop state's kinds: models, entitlements, settings and storage", async () => {
  const firm: PokeKind[] = [];
  subscribeToSyncPokes("org_state", (kind) => firm.push(kind));
  await vi.waitFor(() => expect(firm).toEqual(["resync"]));
  for (const kind of ["models", "entitlements", "settings", "storage", "desktopState"])
    pg.clients[0].emit("notification", { channel: "eigenwelt_sync", payload: JSON.stringify({ org: "org_state", kind }) });
  expect(firm).toEqual(["resync", "models", "entitlements", "settings", "storage"]);
});

it("passes which Back Office containers changed, and none when the trigger names none", async () => {
  const firm: [PokeKind, string[] | null | undefined][] = [];
  subscribeToSyncPokes("org_containers", (kind, containers) => firm.push([kind, containers]));
  await vi.waitFor(() => expect(firm).toEqual([["resync", undefined]]));
  for (const payload of [{ kind: "backOffice", containers: ["core", "0123456789abcdef"] }, { kind: "backOffice", containers: null }, { kind: "backOffice" }])
    pg.clients[0].emit("notification", { channel: "eigenwelt_sync", payload: JSON.stringify({ org: "org_containers", ...payload }) });
  expect(firm).toEqual([["resync", undefined], ["backOffice", ["core", "0123456789abcdef"]], ["backOffice", null], ["backOffice", undefined]]);
});
