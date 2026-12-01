import type { Plugin } from "@opencode/plugin";
import { retryStopReason } from "../session-retry-policy.js";

/** Veto retries that cannot succeed; OpenCode's own schedule bounds the rest. */
export async function registerBoundedProviderRetries(ctx: Plugin.Context): Promise<void> {
  await ctx.session.hook("retry", (event) => {
    if (retryStopReason({ type: "retry", message: event.error.message })) {
      event.decision = { retry: false };
    }
  });
}
