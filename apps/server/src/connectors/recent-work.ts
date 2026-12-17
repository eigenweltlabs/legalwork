import { z } from "zod";
import { convertHtml } from "../agent-sandbox/web-convert.js";
import { gmailThread } from "./mail.js";
import { nativePagePath } from "./native.js";
import type { ConnectorRequest } from "./request.js";

export type RecentProjectFile = { name: string; modifiedAt: number; googleDoc?: boolean };
type Email = Awaited<ReturnType<typeof gmailThread>>[number];
export type RecentThread = { modifiedAt: number; messages: Omit<Email, "html">[] };

// Look for human correspondence before fetching Outlook bodies or converting HTML.
// If a person replied, retain the whole conversation, including any automated message.
export function isProjectMail(from?: string | null, subject?: string | null) {
  return !/(?:^|[<\s.])(?:(?:do[-_.]?)?no(?:t)?[-_.]?reply|notifications?|newsletter|mailer-daemon|postmaster|alerts?)(?:[+_-][^@]*)?@/i.test(from ?? "") &&
    !/\b(?:partner cent(?:er|re)|profile verification|verify your (?:email|account|identity)|sign[- ]in (?:code|alert)|security (?:code|alert)|password reset|one[- ]time (?:code|password)|newsletter|unsubscribe|bestätigungscode|anmeldecode|sicherheitscode|passwort zurücksetzen|konto bestätigen)\b/i.test(subject ?? "");
}

const outlookPage = z.object({
  value: z.array(z.object({
    subject: z.string().nullish(), from: z.object({ emailAddress: z.object({ address: z.string() }) }).nullish(),
    toRecipients: z.array(z.object({ emailAddress: z.object({ address: z.string() }) })).nullish(),
    receivedDateTime: z.string(), body: z.object({ content: z.string(), contentType: z.string() }),
  })),
  "@odata.nextLink": z.string().optional(),
});

async function outlookThread(request: ConnectorRequest, id: string, signal: AbortSignal) {
  const query = new URLSearchParams({ "$filter": `conversationId eq '${id.replaceAll("'", "''")}'`,
    "$select": "subject,from,toRecipients,receivedDateTime,body", "$top": "50" });
  let path = "/v1.0/me/messages?" + query;
  const messages: Email[] = [];
  while (path) {
    signal.throwIfAborted();
    if (messages.length >= 250) throw new Error("Thread too large");
    const page = outlookPage.parse(await request(path, { headers: { Prefer: 'outlook.body-content-type="text"' }, signal }));
    for (const mail of page.value) {
      messages.push({ subject: mail.subject ?? null, from: mail.from?.emailAddress.address ?? null,
        to: mail.toRecipients?.map(to => to.emailAddress.address).join(", ") ?? null, date: Date.parse(mail.receivedDateTime),
        body: mail.body.content, html: mail.body.contentType.toLowerCase() === "html" });
    }
    const next = page["@odata.nextLink"];
    path = next ? nativePagePath(next, "https://graph.microsoft.com", "/v1.0/me/messages") : "";
  }
  return messages;
}

const outlookHeaders = z.object({ value: z.array(z.object({
  conversationId: z.string().nullish(), subject: z.string().nullish(),
  from: z.object({ emailAddress: z.object({ address: z.string().nullish() }) }).nullish(),
})) });

async function threadIds(provider: string, request: ConnectorRequest, signal: AbortSignal, sent: boolean) {
  if (provider === "gmail") {
    const path = "/gmail/v1/users/me/threads?maxResults=25&fields=threads(id)" + (sent ? "&labelIds=SENT" : "");
    const page = z.object({ threads: z.array(z.object({ id: z.string() })).default([]) }).parse(await request(path, { signal }));
    return page.threads.map(thread => thread.id);
  }
  const folder = sent ? "mailFolders/sentitems/" : "";
  const date = sent ? "sentDateTime" : "receivedDateTime";
  const path = `/v1.0/me/${folder}messages?$select=conversationId,${date},from,subject&$orderby=${date}%20desc&$top=${sent ? 25 : 75}`;
  const page = outlookHeaders.parse(await request(path, { signal }));
  return page.value.flatMap(item => item.conversationId && isProjectMail(item.from?.emailAddress.address, item.subject)
    ? [item.conversationId] : []);
}

/** Reserve part of the same 25 conversations for recent work the user participated in.
 * The two header lists overlap. Deduplicate them before requesting any message bodies. */
export async function recentThreads(provider: string, request: ConnectorRequest, signal: AbortSignal): Promise<RecentThread[]> {
  const [recent, sent] = await Promise.all([false, true].map(sent =>
    threadIds(provider, request, signal, sent).catch(() => [])));
  signal.throwIfAborted();
  const participated = [...new Set(sent)];
  const queue = [...new Set([...participated.slice(0, 12), ...recent, ...participated])].slice(0, 25);
  const threads: RecentThread[] = [];
  async function worker() {
    while (!signal.aborted) {
      const id = queue.shift();
      if (!id) return;
      try {
        const raw = await (provider === "gmail" ? gmailThread : outlookThread)(request, id, signal);
        if (!raw.some(mail => isProjectMail(mail.from, mail.subject))) continue;
        const messages = [];
        for (const { html, ...message } of raw.sort((a, b) => a.date - b.date)) {
          if (html) message.body = await convertHtml(message.body, "text", signal);
          if (!Number.isFinite(message.date) || !message.body.trim()) throw new Error("Incomplete conversation");
          messages.push(message);
        }
        const last = messages.at(-1);
        if (last) threads.push({ modifiedAt: last.date, messages });
      } catch { /* Skip the whole conversation if a page or message is unavailable. */ }
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  return threads;
}

const item = z.object({ name: z.string(), lastModifiedDateTime: z.string(), folder: z.unknown().optional() });
const graphPage = z.object({ value: z.array(item) });
const hitsPage = z.object({ value: z.array(z.object({ hitsContainers: z.array(z.object({
  hits: z.array(z.object({ resource: item.extend({ webUrl: z.string() }) })).default([]),
})) })) });

export async function recentCloudFiles(provider: string, request: ConnectorRequest, signal: AbortSignal): Promise<RecentProjectFile[]> {
  if (provider === "google-drive") {
    const query = new URLSearchParams({
      q: "trashed = false and mimeType != 'application/vnd.google-apps.folder' and mimeType != 'application/vnd.google-apps.shortcut'",
      orderBy: "modifiedTime desc", fields: "files(name,modifiedTime,mimeType)", spaces: "drive",
      includeItemsFromAllDrives: "true", supportsAllDrives: "true", pageSize: "25",
    });
    const data = await request("/drive/v3/files?" + query, { signal });
    const files = z.object({ files: z.array(z.object({ name: z.string(), modifiedTime: z.string(), mimeType: z.string().optional() })).default([]) }).parse(data);
    return files.files.map(file => ({
      name: file.name, modifiedAt: Date.parse(file.modifiedTime),
      ...(file.mimeType === "application/vnd.google-apps.document" ? { googleDoc: true } : {}),
    }));
  }
  if (provider === "onedrive-personal") {
    const base = request.apiOrigin === "https://api.onedrive.com" ? "/v1.0/drive" : "/v1.0/me/drive";
    const path = base + "/root/search(q='*')?$orderby=lastModifiedDateTime%20desc&$top=50&$select=name,lastModifiedDateTime,folder";
    const page = graphPage.parse(await request(path, { signal }));
    return page.value.filter(file => !file.folder).map(file => ({ name: file.name, modifiedAt: Date.parse(file.lastModifiedDateTime) }));
  }
  // Restrict business OneDrive to the member's own drive and SharePoint to site libraries.
  const sharepoint = provider === "sharepoint-files";
  const mine = sharepoint ? null : z.object({ webUrl: z.string().url() }).parse(await request("/v1.0/me/drive?$select=webUrl", { signal }));
  const queryString = mine ? `IsDocument:true AND Path:"${mine.webUrl.replaceAll('"', '')}"` : 'IsDocument:true AND NOT Path:"https://*-my.sharepoint.com"';
  const page = hitsPage.parse(await request("/v1.0/search/query", { method: "POST", signal, body: { requests: [{
    entityTypes: ["driveItem"], size: 50, query: { queryString }, fields: ["name", "webUrl", "lastModifiedDateTime"],
    sortProperties: [{ name: "LastModifiedTime", isDescending: true }],
  }] } }));
  const files = page.value.flatMap(value => value.hitsContainers.flatMap(container => container.hits.map(hit => hit.resource)));
  return files.flatMap(file => {
    const url = URL.parse(file.webUrl);
    if (!url || url.protocol !== "https:" || file.folder) return [];
    if (sharepoint && (url.hostname.split(".")[0].endsWith("-my") || /^\/personal\//i.test(url.pathname))) return [];
    if (mine && !url.href.startsWith(new URL(mine.webUrl).href.replace(/\/$/, "") + "/")) return [];
    return [{ name: file.name, modifiedAt: Date.parse(file.lastModifiedDateTime) }];
  });
}
