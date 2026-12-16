import type { OpenCode } from "@opencode/client";
import { Form } from "@opencode/schema/form";
import type { OpenCodeContext } from "./office-plugin-shared.js";
import { serverToken, serverUrl } from "./office-plugin-shared.js";

/** What the card is: its title, the metadata that makes it LegalWork's own, and its hidden answer fields. */
type FormInput = Pick<Parameters<ReturnType<typeof OpenCode.make>["session"]["form"]["create"]>[0], "title" | "metadata" | "fields">;

/**
 * Shows a card of LegalWork's own in the calling chat, as a native form, and
 * waits for the member. The card itself does what the member enters (a
 * password or an app's key goes straight to LegalWork's server); the form's
 * answer carries only references, never a value. Stop, or a chat that goes
 * away, cancels the card, so none is left behind.
 */
export async function nativeFormRequest(context: OpenCodeContext, workspaceId: string, form: FormInput): Promise<{ status: "answered"; answer: unknown } | { status: "cancelled" }> {
  if (!context.sessionID || !context.abort) throw new Error("A card in the chat needs the chat that asks for it.");
  const sessionID = context.sessionID, signal = context.abort;
  // The plugin domain omits forms; use the supported native HTTP API through
  // LegalWork's existing project/session admission proxy.
  // Loaded on first use: the generated client is only needed for such a card.
  const { OpenCode } = await import("@opencode/client");
  const native = OpenCode.make({ baseUrl: `${serverUrl()}/workspace/${encodeURIComponent(workspaceId)}/opencode`,
    headers: { Authorization: `Bearer ${serverToken()}` } });
  const forms = native.session.form;
  const stream = new AbortController();
  const events = native.event.subscribe({ signal: AbortSignal.any([signal, stream.signal]) })[Symbol.asyncIterator]();
  let formID: Form.ID | undefined;
  let resolved = false;
  try {
    // Unlike the plugin's live-only stream, native HTTP SSE starts with
    // server.connected. It confirms subscription before form
    // creation. Immediate replies and reloads cannot fall into an SSE gap.
    if ((await events.next()).done) throw new Error("The chat's input connection is unavailable.");
    signal.throwIfAborted();
    // Keep the ID before sending and let bounded creation finish, so Stop
    // cannot discard the response and leave a newly created card behind.
    formID = Form.ID.create();
    await forms.create({ sessionID, id: formID, title: form.title, metadata: form.metadata, fields: form.fields }, { signal: AbortSignal.timeout(10_000) });
    signal.throwIfAborted();
    while (true) {
      const detail = await forms.get({ sessionID, formID }, { signal });
      resolved = detail.state.status !== "pending";
      if (detail.state.status === "cancelled") return { status: "cancelled" };
      if (detail.state.status === "answered") return { status: "answered", answer: detail.state.answer };
      while (true) {
        const event = await events.next();
        if (event.done) throw new Error("The chat's input connection closed. Inspect the request before retrying.");
        if ((event.value.type === "form.replied" || event.value.type === "form.cancelled") && event.value.data.id === formID && event.value.data.sessionID === sessionID) break;
      }
    }
  } finally {
    stream.abort();
    await events.return?.().catch(() => {});
    // Cancellation/Stop must not leave an orphaned card.
    if (formID && !resolved) await forms.cancel({ sessionID, formID }, { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}
