import type { DynamicToolUIPart } from "ai";
import { appCopyPath } from "@legalwork/types/apps";
import { z } from "@legalwork/types/back-office";

// What the chat needs to know of the agent's app tools before it draws anything (components/chat/utils.ts).

/** The agent's tools that start or change an app's preview: each shows as a card in the chat (app-build-card.tsx). */
export const APP_BUILD_TOOLS = ["legalwork_app_register", "legalwork_app_copy"];

export const AppBuildInputSchema = z.object({ path: z.string().optional(), id: z.string().optional() });

/** The working copy a call is about, as the agent names it: what makes two calls one card. */
export function appBuildPath(part: DynamicToolUIPart): string | null {
  const input = AppBuildInputSchema.safeParse(part.input).data;
  const path = input?.path ?? (part.toolName === "legalwork_app_copy" && input?.id ? `Apps/${input.id}` : undefined);
  return path ? appCopyPath(path) : null;
}
