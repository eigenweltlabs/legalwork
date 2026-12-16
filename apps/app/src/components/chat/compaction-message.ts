import type { UIMessage } from "ai";

export function isCompactionMessage(message: UIMessage) {
  const metadata: unknown = message.metadata;
  if (!metadata || typeof metadata !== "object" || !("opencode" in metadata)) return false;
  const opencode: unknown = metadata.opencode;
  return Boolean(opencode && typeof opencode === "object" && "summary" in opencode && opencode.summary === true);
}
