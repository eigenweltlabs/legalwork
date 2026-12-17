import { expect, test } from "bun:test";
import { recentCloudFiles, recentThreads } from "./recent-work.js";
import type { ConnectorRequest } from "./request.js";

const signal = new AbortController().signal;
const date = "2026-10-25T13:00:00Z";
const body = "Confidential agreement ".repeat(600) + "LAST PARAGRAPH";

test("Gmail uses full bodies for all replies without the snippet or attachment, and skips broken conversations", async () => {
  const part = (text: string) => ({ mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") } });
  const reply = (id: string, text: string) => ({ id, internalDate: id, snippet: "preview",
    payload: { parts: [part(text), { ...part("attachment"), filename: "file.txt" }] } });
  const calls: string[] = [];
  const result = await recentThreads("gmail", async path => {
    calls.push(path);
    if (path.includes("maxResults=25")) return { threads: [{ id: "ok" }, { id: "missing" }] };
    return { messages: [reply("2", body), reply("1", path.includes("ok") ? "First" : "")] };
  }, signal);
  expect(calls.filter(path => path.includes("labelIds=SENT"))).toHaveLength(1);
  expect(calls.slice(2).every(path => path.endsWith("?format=full"))).toBe(true);
  expect(result).toHaveLength(1);
  expect(result[0].messages.map(mail => mail.body)).toEqual(["First", body]);
});

test("Outlook deduplicates conversation IDs, follows pages, and drops incomplete threads", async () => {
  const mail = (content: string, receivedDateTime: string) => ({ body: { content, contentType: "text" }, receivedDateTime });
  const paths: string[] = [];
  const result = await recentThreads("outlook", async (path, options) => {
    paths.push(path);
    if (path.includes("$orderby")) return { value: [
      { conversationId: "notification", from: { emailAddress: { address: "noreply@example.com" } } },
      { conversationId: "one", subject: "Newsletter" }, { conversationId: "one" }, { conversationId: "one" },
      { conversationId: "incomplete" },
    ] };
    if (!options?.headers?.Prefer) throw new Error("Missing text preference");
    if (path.includes("page=2")) return { value: [mail("Opening", "2026-01-01")] };
    return { value: [mail(body, date)], "@odata.nextLink": path.includes("incomplete")
      ? "https://other.invalid/v1.0/me/messages?page=2" : "https://graph.microsoft.com/v1.0/me/messages?page=2" };
  }, signal);
  expect(paths).toHaveLength(5);
  expect(result).toHaveLength(1);
  expect(result[0].messages.map(mail => mail.body)).toEqual(["Opening", body]);
});

test("sent items get space alongside fresh mail and never increase the 25-thread budget", async () => {
  const reads: string[] = [];
  const result = await recentThreads("outlook", async path => {
    if (path.includes("$orderby")) {
      const prefix = path.includes("/sentitems/") ? "sent" : "inbox";
      return { value: Array.from({ length: 25 }, (_, index) => ({ conversationId: index ? prefix + index : "shared" })) };
    }
    const filter = new URL(path, "https://graph.microsoft.com").searchParams.get("$filter") ?? "";
    reads.push(filter);
    return { value: [{ body: { content: "Entire email", contentType: "text" }, receivedDateTime: date }] };
  }, signal);
  expect(result).toHaveLength(25);
  expect(reads).toHaveLength(25);
  expect(new Set(reads).size).toBe(25);
  expect(reads.some(value => value.includes("sent1"))).toBe(true);
  expect(reads.some(value => value.includes("inbox1"))).toBe(true);
});

test("inbox threads still work if the sent list is unavailable", async () => {
  const result = await recentThreads("outlook", async path => {
    if (path.includes("/sentitems/")) throw new Error("Missing folder");
    if (path.includes("$orderby")) return { value: [{ conversationId: "inbox" }] };
    return { value: [{ body: { content: "Entire email", contentType: "text" }, receivedDateTime: date }] };
  }, signal);
  expect(result).toHaveLength(1);
});

test("Drive requests only recent metadata, excluding folders", async () => {
  const result = await recentCloudFiles("google-drive", async path => {
    const params = new URL(path, "https://example.com").searchParams;
    expect(params.get("orderBy")).toBe("modifiedTime desc");
    expect(params.get("fields")).toBe("files(name,modifiedTime,mimeType)");
    expect(params.get("pageSize")).toBe("25");
    expect(params.get("q")).toContain("mimeType != 'application/vnd.google-apps.folder'");
    return { files: [{ name: "Lease.docx", modifiedTime: date },
      { name: "Draft agreement", modifiedTime: date, mimeType: "application/vnd.google-apps.document" }] };
  }, signal);
  expect(result).toEqual([{ name: "Lease.docx", modifiedAt: Date.parse(date) },
    { name: "Draft agreement", modifiedAt: Date.parse(date), googleDoc: true }]);
});

test("OneDrive and SharePoint never mix personal and site search results", async () => {
  const drive = "https://firm-my.sharepoint.com/personal/user/Documents";
  const file = (name: string, dir: string) => ({ name, lastModifiedDateTime: date, webUrl: dir + "/" + name });
  const personal = file("Private.docx", drive);
  const site = file("Corporate.docx", "https://firm.sharepoint.com/sites/Company");
  const request: ConnectorRequest = async (path, options) => {
    if (path.includes("/me/drive?")) return { webUrl: drive };
    if (path.includes("/root/search")) return { value: [personal, { ...site, folder: {} }] };
    expect(path).toBe("/v1.0/search/query");
    expect(JSON.stringify(options?.body)).toContain('"isDescending":true');
    return { value: [{ hitsContainers: [{ hits: [site, personal].map(resource => ({ resource })) }] }] };
  };
  for (const [provider, expected] of Object.entries({ onedrive: personal, "sharepoint-files": site, "onedrive-personal": personal })) {
    expect(await recentCloudFiles(provider, request, signal)).toEqual([{ name: expected.name, modifiedAt: Date.parse(date) }]);
  }
});
