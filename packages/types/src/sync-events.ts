import { z } from "zod";

/**
 * A sync event says only that projects, wikis, tasks, the firm's policy or its hub changed; whoever hears it
 * pulls, or re-reads, what changed. `resync` comes first on every
 * connection: what happened before it may have been missed. The platform
 * sends them to a LegalWork server (GET /api/sync/events), and a LegalWork
 * server to the app windows showing it (GET /sync/events).
 */
/**
 * Which thing of a kind changed, so a window re-reads exactly that one instead
 * of everything of the kind. A kind that appears in a poke without scopes
 * means "anything of this kind may have changed".
 * - `session`: a chat's run state or listing changed (`status` when known).
 * - `files`: something inside `path` (a folder relative to the project's
 *   content root, "" = the root) of a project the window watches changed.
 * - `wiki`: a file of a wiki the window watches changed.
 * - `stopwatch`: the private stopwatch changed.
 */
const SyncScopeSchema = z.object({
  kind: z.enum(["session", "files", "wiki", "stopwatch"]),
  workspaceId: z.string().optional(),
  sessionId: z.string().optional(),
  status: z.enum(["busy", "idle", "retry"]).optional(),
  wikiId: z.string().optional(),
  path: z.string().optional(),
});
export type SyncScope = z.infer<typeof SyncScopeSchema>;

const SyncPokeSchema = z.object({
  projects: z.boolean().optional(),
  wikis: z.boolean().optional(),
  projectNotes: z.boolean().optional(),
  backOffice: z.boolean().optional(),
  /** With `backOffice`, from the firm: the containers that changed (`core`, any other by digest); absent or null: any. */
  backOfficeContainers: z.array(z.string()).nullable().optional(),
  tasks: z.boolean().optional(),
  policy: z.boolean().optional(),
  hub: z.boolean().optional(),
  sessions: z.boolean().optional(),
  approvals: z.boolean().optional(),
  resync: z.boolean().optional(),
  groups: z.boolean().optional(),
  reload: z.boolean().optional(),
  metadata: z.boolean().optional(),
  reviews: z.boolean().optional(),
  suggestions: z.boolean().optional(),
  sandbox: z.boolean().optional(),
  views: z.boolean().optional(),
  queues: z.boolean().optional(),
  /** The managed engine stopped or came back: read /health. */
  engine: z.boolean().optional(),
  /** Something in a watched project folder changed (see `scopes`). */
  files: z.boolean().optional(),
  /** A watched wiki changed on disk (see `scopes`). */
  wiki: z.boolean().optional(),
  /** Due calendar reminders are waiting to be claimed. */
  reminders: z.boolean().optional(),
  /** The private stopwatch changed. */
  stopwatch: z.boolean().optional(),
  /** Increases with every event of one server; a window that saw a gap re-reads. */
  rev: z.number().int().nonnegative().optional(),
  /** On the resync event: this stream's id, for subscriptions that live as long as the stream. */
  connection: z.string().optional(),
  /** Which things changed; see SyncScope. */
  scopes: z.array(SyncScopeSchema).optional(),
  /** The app registry changed: an app was registered, removed, or its health changed. */
  apps: z.boolean().optional(),
});
export type SyncPoke = z.infer<typeof SyncPokeSchema>;

/** What a window asks its server to watch while its sync stream is open. */
const LiveSubscriptionSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1).max(200), kind: z.literal("files"), workspaceId: z.string().min(1) }),
  z.object({ id: z.string().min(1).max(200), kind: z.literal("wiki"), wikiId: z.string().min(1) }),
]);
export type LiveSubscription = z.infer<typeof LiveSubscriptionSchema>;
export const LiveSubscriptionRequestSchema = z.object({
  connection: z.string().min(1).max(200),
  add: z.array(LiveSubscriptionSchema).max(200).optional(),
  remove: z.array(z.string().min(1).max(200)).max(200).optional(),
});
export type LiveSubscriptionRequest = z.infer<typeof LiveSubscriptionRequestSchema>;

/** The poke flag each scope kind belongs to. */
export const syncScopeFlag = { session: "sessions", files: "files", wiki: "wiki", stopwatch: "stopwatch" } as const;

/** The scopes of `kind` in a poke: null when the kind is absent, [] when it covers everything of the kind. */
export function scopesOf(poke: SyncPoke, kind: SyncScope["kind"]): SyncScope[] | null {
  if (!poke[syncScopeFlag[kind]]) return null;
  // A kind announced both with and without a scope in one batch is sent without scopes.
  return poke.scopes?.filter(scope => scope.kind === kind) ?? [];
}

/** An event's data as a sync event, or null when it is none. */
export function syncPokeOf(data: string): SyncPoke | null {
  try {
    const poke = SyncPokeSchema.safeParse(JSON.parse(data));
    return poke.success ? poke.data : null;
  } catch {
    return null;
  }
}

/** Feed it a server-sent event stream's text as it comes; it hands on each event's data. */
export function serverSentEvents(onData: (data: string) => void): (text: string) => void {
  let buffer = "";
  return (text) => {
    buffer += text.replace(/\r\n?/g, "\n");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
      if (data.length > 0) onData(data.join("\n"));
    }
  };
}
