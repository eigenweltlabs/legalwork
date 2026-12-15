import type { SessionContext } from "@opencode/plugin/promise/session";

const PROGRESS_REMINDER = "If more tools are needed, first tell the user in one visible sentence what you found and what's next. Continue in the same response. If finished, give the result directly.";
const UPDATE_INTERVAL = 4;

// Rebuild the same chronological reminders on every request so earlier messages
// stay cacheable. Never persist them as user messages or split a parallel batch.
export function withProgressReminders(messages: SessionContext["messages"]) {
  const result: SessionContext["messages"] = [];
  let calls = 0;
  let interval = 1; // Catch a missed opening as soon as the first results arrive.
  for (const [index, message] of messages.entries()) {
    result.push(message);
    if (message.role === "user") {
      calls = 0;
      interval = 1;
    } else if (message.role === "assistant" && message.content.some(part => part.type === "text" && part.text.trim())) {
      calls = 0;
      interval = UPDATE_INTERVAL;
    } else if (message.role === "tool") {
      calls += message.content.filter(part => part.type === "tool-result").length;
      if (calls < interval || messages[index + 1]?.role === "tool") continue;
      result.push({ role: "system", content: [{ type: "text", text: PROGRESS_REMINDER }] });
      calls = 0;
      interval = UPDATE_INTERVAL;
    }
  }
  return result;
}
