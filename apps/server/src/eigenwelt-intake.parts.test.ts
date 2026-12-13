import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  recordAddNote,
  recordDeleteAttachment,
  recordDownloadAttachment,
  recordIntakeSubmission,
  recordListAttachments,
  recordListNotes,
  recordUploadAttachment,
  type IntakeClient,
} from "./eigenwelt-intake.js";

/** The firm's record part routes a task's notes, attachments and intake go by (task-records.ts), on the wire. */

const client: IntakeClient = { platformURL: "https://platform.test", platformToken: "tok_secret" };
const TASK = "11111111-1111-4111-8111-111111111111";
const FILE = "33333333-3333-4333-8333-333333333333";

type Call = { url: string; method: string; body: unknown };
const originalFetch = globalThis.fetch;
let calls: Call[] = [];
let answer: () => Response = () => Response.json({});

beforeEach(() => {
  calls = [];
  answer = () => Response.json({});
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ?? null });
    return answer();
  }, { preconnect: originalFetch.preconnect });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("notes", () => {
  test("reads a task's notes, dropping entries it cannot show", async () => {
    answer = () => Response.json({ notes: [
      { id: "n1", body: "Angerufen.", source: "agent", authorUserId: "user_ada", authorName: "Ada", authorEmail: null, createdAt: "2026-09-16T08:00:00.000Z" },
      { id: "", body: "no id" },
    ] });
    expect(await recordListNotes(client, TASK)).toEqual([
      { id: "n1", body: "Angerufen.", source: "agent", authorUserId: "user_ada", authorName: "Ada", authorEmail: null, createdAt: "2026-09-16T08:00:00.000Z" },
    ]);
    expect(calls[0]).toMatchObject({ method: "GET", url: `https://platform.test/api/back-office/records/${TASK}/notes` });
  });

  test("sends a note under its own id and time, with who wrote it", async () => {
    await recordAddNote(client, TASK, { id: "n2", body: "Vollmacht liegt vor.", createdAt: "2026-09-16T09:00:00.000Z", source: "agent" });
    expect(calls[0]).toMatchObject({ method: "POST", url: `https://platform.test/api/back-office/records/${TASK}/notes` });
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ id: "n2", body: "Vollmacht liegt vor.", createdAt: "2026-09-16T09:00:00.000Z", source: "agent" });
  });
});

describe("attachments", () => {
  test("lists a task's attachments", async () => {
    answer = () => Response.json({ attachments: [{ id: FILE, filename: "Entwurf.txt", contentType: "text/plain", size: 9 }, { filename: "no id" }] });
    expect(await recordListAttachments(client, TASK)).toEqual([{ id: FILE, filename: "Entwurf.txt", contentType: "text/plain", size: 9 }]);
    expect(calls[0]!.url).toBe(`https://platform.test/api/back-office/records/${TASK}/attachments`);
  });

  test("uploads one file under the client's id as multipart files[] and reads the attachment back", async () => {
    answer = () => Response.json({ id: FILE, filename: "Entwurf.txt", contentType: "text/plain", size: 9 });
    const stored = await recordUploadAttachment(client, TASK, { id: FILE, filename: "Entwurf.txt", contentType: "text/plain", bytes: new TextEncoder().encode("Vollmacht") });
    expect(stored).toEqual({ id: FILE, filename: "Entwurf.txt", contentType: "text/plain", size: 9 });
    expect(calls[0]).toMatchObject({ method: "POST", url: `https://platform.test/api/back-office/records/${TASK}/attachments` });
    const form = calls[0]!.body;
    if (!(form instanceof FormData)) throw new Error("The upload was not a form");
    expect(form.get("id")).toBe(FILE);
    const file = form.get("files[]");
    if (!(file instanceof File)) throw new Error("files[] did not carry a File");
    expect(file.name).toBe("Entwurf.txt");
    expect(await file.text()).toBe("Vollmacht");
    // The old shape of the answer reads the same.
    answer = () => Response.json({ attachments: [{ id: FILE, filename: "Entwurf.txt", contentType: "text/plain", size: 9 }] });
    expect((await recordUploadAttachment(client, TASK, { id: FILE, filename: "Entwurf.txt", contentType: "text/plain", bytes: new Uint8Array(9) }))?.id).toBe(FILE);
  });

  test("refuses a file over the relay's cap before any request", async () => {
    await expect(recordUploadAttachment(client, TASK, { id: FILE, filename: "big.bin", contentType: "application/octet-stream", bytes: new Uint8Array(25 * 1024 * 1024 + 1) }))
      .rejects.toMatchObject({ status: 413, code: "intake_too_large" });
    expect(calls).toHaveLength(0);
  });

  test("downloads the bytes and removes a file", async () => {
    answer = () => new Response("PDF", { headers: { "Content-Type": "application/pdf" } });
    expect(new TextDecoder().decode(await recordDownloadAttachment(client, TASK, FILE))).toBe("PDF");
    expect(calls[0]!.url).toBe(`https://platform.test/api/back-office/records/${TASK}/attachments/${FILE}`);
    answer = () => Response.json({ ok: true });
    await recordDeleteAttachment(client, TASK, FILE);
    expect(calls[1]).toMatchObject({ method: "DELETE", url: `https://platform.test/api/back-office/records/${TASK}/attachments/${FILE}` });
  });
});

describe("intake", () => {
  test("reads the submission a task was filed from, and none for a task filed elsewhere", async () => {
    answer = () => Response.json({ submission: { subject: "Anfrage" } });
    expect(await recordIntakeSubmission(client, TASK)).toEqual({ subject: "Anfrage" });
    expect(calls[0]!.url).toBe(`https://platform.test/api/back-office/records/${TASK}/intake`);
    answer = () => Response.json({ code: "not_found", message: "Not an intake task." }, { status: 404 });
    expect(await recordIntakeSubmission(client, TASK)).toBeNull();
  });
});
