/**
 * OpenCode owns the retry schedule. LegalWork only stops retries that cannot
 * succeed: some providers report a dead key or an exhausted budget as a
 * retryable status, which OpenCode would otherwise retry for over a minute.
 */
export function retryStopReason(status: { type: string; message?: string }) {
  if (status.type !== "retry") return null;
  const message = status.message ?? "Provider unavailable";
  const terminal = /(?:invalid.?api.?key|authentication failed|unauthorized|insufficient.quota|budget.{0,30}(?:exceeded|exhausted)|usage pricing.{0,40}unavailable)/i.test(message);
  if (!terminal) return null;
  return `Automatic retries stopped. ${message.slice(0, 1000)}\n\nCheck the provider connection or choose another model, then send the request again.`;
}
