import { randomUUID } from "node:crypto";
import { Plugin } from "@opencode/plugin";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { gatewayWireTokens, recordGatewayCostRequest, type GatewayCostRequest } from "../gateway-cost-store.js";

const settingsSchema = z.object({ sharedConfiguration: z.object({ providers: z.object({
  eigenwelt: z.object({ settings: z.object({ baseURL: z.string() }) }).optional(),
}) }) });
const responseMetadata = z.object({ id: z.string().min(1).max(200).optional(), usage: z.unknown().optional(),
  type: z.string().max(200).optional(), choices: z.array(z.object({ finish_reason: z.string().nullish() }).passthrough()).optional() });
const MAX_FRAME = 64 * 1024;
/** After the model finished, wait this long at most for the gateway's usage-only tail frame. */
export const USAGE_TAIL_MS = 5_000;
const FINISHED_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed", "response.done"]);

/** Observe IDs and usage only. Every byte of model output passes unchanged.
 *
 * The model body is forwarded through one pass-through stream instead of a
 * tee: a tee keeps the upstream request open until its second branch is read
 * to the end, so Stop let the model run on (and bill) until its natural end.
 * Here a cancel from the engine reaches the gateway at once. Only when the
 * model has already finished (native providers may stop reading after
 * finish_reason) the plugin keeps reading briefly for the usage-only tail. */
export default Plugin.define({ id: "legalwork.costs", async setup(ctx) {
  const { directory, settingsPath } = ctx.options;
  if (typeof directory !== "string" || typeof settingsPath !== "string") return;
  const admitted = new WeakMap<Request, Omit<GatewayCostRequest, "requestId">>();
  await ctx.session.hook("http.request", async event => {
    if (event.model.providerID !== "eigenwelt") return;
    try {
      const settings = settingsSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")));
      const base = settings.sharedConfiguration.providers.eigenwelt?.settings.baseURL;
      if (!base) return;
      const expected = new URL(base), actual = new URL(event.request.url);
      if (actual.origin !== expected.origin || !actual.pathname.startsWith(expected.pathname.replace(/\/$/, "") + "/") ||
        !/\/(?:chat\/completions|responses)\/?$/.test(actual.pathname)) return;
      // The gateway keeps this tag with the request's cost (LiteLLM request
      // tags), so spend per kind, such as follow-up suggestions (`generate`),
      // can be summed for every firm. Only the kind: never ids or content.
      const tags = [event.request.headers.get("x-litellm-tags"), `legalwork-kind-${event.kind}`];
      event.request.headers.set("x-litellm-tags", tags.filter(Boolean).join(","));
      admitted.set(event.request, { sessionId: event.sessionID, modelId: event.model.id,
        kind: event.kind, createdAt: Date.now() });
    } catch { /* Cost observation never prevents model work. */ }
  });
  await ctx.session.hook("http.response", async event => {
    const base = admitted.get(event.request);
    const parsedId = z.string().uuid().safeParse(event.response.headers.get("x-litellm-call-id"));
    if (!base) return;
    const record: GatewayCostRequest = { ...base, requestId: parsedId.success ? parsedId.data : randomUUID() };
    let writes = Promise.resolve();
    const save = () => { writes = writes.then(() => recordGatewayCostRequest(directory, { ...record })).catch(() => {}); return writes; };
    await save();
    const upstream = event.response.body;
    if (!upstream) return;
    const sse = /text\/event-stream/i.test(event.response.headers.get("content-type") ?? "");
    const decoder = new TextDecoder();
    let buffered = "", dropping = false, finished = false, closed = false;
    const observe = (text: string) => {
      let value: unknown;
      try { value = JSON.parse(text); } catch { return; }
      const metadata = responseMetadata.safeParse(value);
      if (!metadata.success) return;
      if (metadata.data.choices?.some(choice => typeof choice.finish_reason === "string") ||
        (metadata.data.type !== undefined && FINISHED_EVENTS.has(metadata.data.type))) finished = true;
      let changed = false;
      if (metadata.data.id && !record.responseId) { record.responseId = metadata.data.id; changed = true; }
      const gatewayCost = z.object({ cost: z.number().finite().nonnegative() }).safeParse(metadata.data.usage);
      if (gatewayCost.success) { record.costEur = gatewayCost.data.cost; finished = true; }
      const tokens = gatewayWireTokens(metadata.data.usage);
      if (tokens) { record.tokens = tokens; finished = true; }
      if (changed) void save();
    };
    const consume = (chunk: Uint8Array) => {
      buffered += decoder.decode(chunk, { stream: true });
      if (sse) {
        let end: number;
        while ((end = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, end).trimEnd(); buffered = buffered.slice(end + 1);
          if (!dropping && line.length <= MAX_FRAME && line.startsWith("data:")) observe(line.slice(5).trim());
          dropping = false;
        }
      }
      if (buffered.length > MAX_FRAME) { buffered = ""; dropping = true; }
    };
    const complete = () => {
      if (closed) return;
      closed = true;
      buffered += decoder.decode();
      if (!dropping && buffered.length <= MAX_FRAME) observe(sse ? buffered.replace(/^data:\s*/, "") : buffered);
      record.completedAt = Date.now(); void save();
    };
    const reader = upstream.getReader();
    const drainTail = async () => {
      const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, USAGE_TAIL_MS);
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          consume(value);
        }
      } catch { /* The usage tail is optional. */ }
      finally { clearTimeout(timer); complete(); }
    };
    const forwarded = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) { complete(); controller.close(); return; }
          controller.enqueue(value);
          try { consume(value); } catch { /* Observation must never change response delivery. */ }
        } catch (error) { complete(); controller.error(error); }
      },
      cancel(reason) {
        // The engine stopped reading. A finished model may still owe the usage
        // tail; anything else (Stop, abort) cancels the gateway request now.
        if (finished && !closed) { void drainTail(); return; }
        complete();
        return reader.cancel(reason).catch(() => {});
      },
    }, { highWaterMark: 0 });
    event.response = new Response(forwarded, { status: event.response.status, statusText: event.response.statusText, headers: event.response.headers });
  });
} });
