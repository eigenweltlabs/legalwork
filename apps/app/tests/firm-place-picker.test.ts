import { expect, test } from "bun:test";
import type { BackOfficeRecord } from "@legalwork/types/back-office";
import type { BackOfficeState } from "../src/react-app/domains/back-office/api";
import { firmPlaceLabel, matterClientIds } from "../src/react-app/domains/workspace/firm-place-picker";

const record = (id: string, objectId: string, values: Record<string, unknown>) => ({ id, objectId, values, revision: 1 }) as unknown as BackOfficeRecord;
const state = { records: [
  record("client-1", "clients", { name: "Northstar GmbH" }),
  record("matter-1", "matters", { name: "Commercial dispute", clients: ["client-1"] }),
] } as unknown as BackOfficeState;

test("a new project's place reads as its Files page path", () => {
  expect(firmPlaceLabel(state, { kind: "projects" }, "Know-how")).toBe("Firm storage › Projects › Know-how");
  expect(firmPlaceLabel(state, { kind: "matter", matterId: "matter-1" }, "Claim")).toBe("Firm storage › Matters › Commercial dispute");
  // Picked under its client, the place shows the client's folder.
  expect(firmPlaceLabel(state, { kind: "matter", matterId: "matter-1", clientId: "client-1" }, "Claim")).toBe("Firm storage › Clients › Northstar GmbH › Commercial dispute");
});

test("a matter's clients come from its client relation, one or many", () => {
  expect(matterClientIds(state.records[1])).toEqual(["client-1"]);
  expect(matterClientIds(record("m", "matters", { clients: "client-2" }))).toEqual(["client-2"]);
  expect(matterClientIds(record("m", "matters", {}))).toEqual([]);
  expect(matterClientIds(undefined)).toEqual([]);
});
