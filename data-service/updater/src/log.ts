// The updater's log: one JSON object per line, for the firm's log collector. Details of a
// failure stay here; Eigenwelt hears only what failed.

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
