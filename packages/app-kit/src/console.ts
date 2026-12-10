import type { AppLogEntry } from "@legalwork/types/apps";
import { notify } from "./bridge";

// What the app writes to its console also goes to its host: there a preview's
// lines land in the log the agent that builds it reads. Sent in batches, so an
// app that logs in a loop costs one notice per moment, not one per line.

const LEVELS = ["debug", "log", "info", "warn", "error"] as const;
const FLUSH_MS = 250;

let batch: AppLogEntry[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function flush(): void {
  timer = null;
  const entries = batch;
  batch = [];
  if (entries.length) notify({ notice: "log", entries });
}

/** One value as the console line shows it: text as it is, errors with their stack, everything else as JSON where it can be. */
export function consoleText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  if (value === undefined) return "undefined";
  if (typeof value === "function") return `[function ${value.name || "anonymous"}]`;
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "bigint") return `${value}n`;
  if (typeof Node !== "undefined" && value instanceof Node) return `[${value.nodeName.toLowerCase()} element]`;
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return `${item}n`;
      if (item instanceof Error) return item.stack ?? `${item.name}: ${item.message}`;
      if (typeof item === "object" && item !== null) {
        if (seen.has(item)) return "[circular]";
        seen.add(item);
      }
      return item;
    }) ?? String(value);
  } catch {
    return String(value);
  }
}

/** From now on the console's lines go to the host too; the console itself works as before. */
export function captureConsole(): void {
  for (const level of LEVELS) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      batch.push({ level, text: args.map(consoleText).join(" ") });
      timer ??= setTimeout(flush, FLUSH_MS);
    };
  }
}
