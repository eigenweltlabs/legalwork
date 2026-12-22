import { SystemOneConfigurationSchema, type SystemOneConfiguration } from "./systemone-schema.js";
import type { EigenweltCheckoutSelection } from "@legalwork/types/eigenwelt-checkout";
import { EIGENWELT_SIGN_IN_TIMEOUT_MS } from "./eigenwelt-checkout.js";
/**
 * Server-side "Sign in with Eigenwelt" + platform model manifest.
 *
 * The LegalWork server (a long-lived node process) owns the whole OAuth
 * dance so the desktop app never sees Clerk configuration and the engine
 * needs no auth plugin:
 *
 *   1. startEigenweltSignIn() binds a loopback port from the account's own
 *      sign-in ports (loopback-ports.ts), generates PKCE verifier+challenge and a random
 *      `state`, and returns the platform interstitial URL
 *      (https://platform.eigenweltlabs.com/desktop/connect) for the app to open.
 *   2. The interstitial runs under the user's normal web session: sign-in if
 *      needed, firm (organization) picker, then redirect to Clerk's
 *      /oauth/authorize with our challenge and redirect_uri
 *      http://127.0.0.1:<port>/callback.
 *   3. The loopback catches the authorization code and forwards
 *      {state, code, verifier, port} to the platform's exchange endpoint,
 *      which performs the Clerk token exchange server-side and mints a
 *      durable per-(user, org) virtual key plus the current model manifest.
 *   4. The app long-polls waitForEigenweltSignIn() and, on success, writes
 *      the provider block into the per-workspace runtime config and stores
 *      the key in the engine auth store.
 *
 * fetchEigenweltManifest() backs the "Paste an API key" path (and the
 * periodic model refresh): it returns the gateway baseURL and model list
 * from the platform's public manifest endpoint.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { listenOnLoopback, loopbackPortCandidates, LoopbackPortsBusyError } from "./loopback-ports.js";

import {
  readRuntimeOpencodeConfig,
  writeRuntimeOpencodeConfig,
} from "./runtime-opencode-config-store.js";
import { resolveModelLimit } from "./model-limits.js";
import { nativeGatewayModelControls, nativeProviderModels, type OpenCodeModelConfig, type NativeProviderModels } from "./opencode-model-config.js";
import type { ServerConfig } from "./types.js";

/** The ports this account's sign-ins try, in order. Clerk accepts any loopback
 * port (RFC 8252); the platform accepts LOOPBACK_CALLBACK_RANGE. On a shared
 * Windows host each account starts on a port of its own. */
export function eigenweltSignInPorts(): number[] {
  return loopbackPortCandidates("eigenweltSignIn");
}

const DEFAULT_WAIT_TIMEOUT_MS = 120_000;

export class EigenweltSignInTimeoutError extends Error {
  constructor() {
    super("This sign-in timed out. If checkout is still open in your browser, finish it first. Then return to LegalWork and restart sign-in. You do not need to repeat a completed checkout.");
  }
}

import { eigenweltPlatformUrl, validateEigenweltDataUrl, validateEigenweltPlatformUrl, eigenweltCallbackPlatform, LEGALWORK_CLIENT_HEADERS } from "./eigenwelt-endpoints.js";
export { eigenweltPlatformUrl, validateEigenweltPlatformUrl } from "./eigenwelt-endpoints.js";

export type EigenweltManifestModel = OpenCodeModelConfig & {
  routing?: import("@legalwork/types/model-routing").ModelRouting;
  id: string;
  name?: string;
  description?: string;
  contextLength?: number;
  /**
   * Longest single response the gateway allows, in tokens. Absent on platforms
   * that predate it, and for models the gateway knows nothing about.
   */
  maxOutputTokens?: number;
  toolCall?: boolean;
  reasoning?: boolean;
  /** Where the deployment runs: "EU" or an ISO 3166 alpha-2 code ("US"). */
  region?: string;
  /** Plain-English hosting label, e.g. "Europe". */
  hostedIn?: string;
  /** The model behind the Eigenwelt name, e.g. "DeepSeek V4 Flash". */
  upstreamModel?: string;
  /** What the model reads, e.g. ["text", "image", "pdf"]. Absent (platforms
   *  before the field) = text only. */
  inputModalities?: EigenweltInputModality[];
};

/** What a model can read, in the gateway manifest's modality spelling. Only
 *  these values reach the engine config: an unknown one fails its schema. */
export const EIGENWELT_INPUT_MODALITIES = ["text", "image", "pdf"] as const;
export type EigenweltInputModality = (typeof EIGENWELT_INPUT_MODALITIES)[number];

/**
 * A model's input list as the engine takes it: "text" always, then the known
 * modalities the platform named, in a fixed order. Undefined when the
 * platform sent no list, which leaves the engine's default (text only).
 */
export function eigenweltInputModalities(value: unknown): EigenweltInputModality[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return EIGENWELT_INPUT_MODALITIES.filter((modality) => modality === "text" || value.includes(modality));
}

/** The signed-in seat's included usage for the current window (cents, plus a percentage). */
export type EigenweltUsage = {
  /** The included allowance cadence: current platforms use calendar months;
   *  older platforms may still send a week or day. */
  window: "day" | "week" | "month";
  allowanceCents: number;
  remainingCents: number;
  /** Share of this window's allowance consumed, 0–100 (server-computed). */
  usedPercent: number;
  /** ISO timestamp when the allowance resets; null when unknown or without an allowance. */
  resetsAt: string | null;
  /** @deprecated The same numbers under the pre-weekly names; read the fields above. */
  dailyAllowanceCents: number;
  dailyRemainingCents: number;
  dailyUsedPercent: number;
  extraUsageEnabled: boolean;
  prepaidBalanceCents: number;
};

/**
 * Subscription entitlements the platform attaches to the exchange payload.
 * OPTIONAL end to end: an older platform omits it, so every consumer must
 * treat "no entitlements" as the free/legacy tier and not break.
 */
export type EigenweltEntitlements = {
  /** Stable plan ID; usage and billing depend on the firm's purchased offer. */
  plan: "sync" | "plus" | "pro" | "max" | null;
  subscriptionStatus: string | null;
  /**
   * ISO timestamp when the 7-day trial ends (or ended — compare against now);
   * null when the platform sent none or the value was malformed. Pair with
   * `subscriptionStatus === "trialing"` to know a trial is still running.
   */
  trialEndsAt: string | null;
  features: string[];
  seats: number;
  usage: EigenweltUsage;
};

export type EigenweltAccountIdentity = import("@legalwork/types/desktop-ipc").EigenweltAccountIdentity;

/**
 * Paid-models check. The platform emits the `premium_models` feature ONLY when
 * the org isEntitled (an active/trialing/past_due status) on a plan that
 * includes the Eigenwelt models (every current plan does; a lapsed one does not), so
 * this is the authoritative signal — stricter than merely being signed in or
 * subscribed. Used to gate the paid Eigenwelt provider.
 */
export function eigenweltHasPremiumModels(
  entitlements: EigenweltEntitlements | null | undefined,
): boolean {
  return entitlements?.features.includes("premium_models") ?? false;
}

/**
 * Where the firm's synced data lives when that is its own data service, and
 * the short-lived data token for it (sign-in and every refresh bring both).
 * Absent for firms whose data Eigenwelt hosts.
 */
export type EigenweltDataAccess = { url: string; token: string; expiresAt: number };

export type EigenweltSignInPayload = {
  preferredAiProvider?: "openai" | "other";
  systemOne?: SystemOneConfiguration;
  apiKey: string;
  baseURL: string;
  orgId?: string;
  orgName?: string;
  account?: EigenweltAccountIdentity;
  models: EigenweltManifestModel[];
  /** Present only when the platform ships subscription data (parse tolerantly). */
  entitlements?: EigenweltEntitlements;
  /** Short-lived Bearer for the platform hub APIs (~15 min). Secret. */
  platformToken?: string;
  /** Epoch millis when `platformToken` expires; the server refreshes before then. */
  accessTokenExpiresAt?: number;
  /** Long-lived rotating refresh token (secret) — server-side only after sign-in. */
  refreshToken?: string;
  /** Platform origin for hub/billing links, e.g. https://platform.eigenweltlabs.com. */
  platformURL?: string;
  /** The firm's own data service, when its data lives there. Secret token. */
  dataAccess?: EigenweltDataAccess;
};

export type EigenweltManifest = {
  systemOne?: SystemOneConfiguration;
  baseURL: string;
  models: EigenweltManifestModel[];
};

type SignInSession = {
  result: Promise<EigenweltSignInPayload>;
};

const sessions = new Map<string, SignInSession>();

/**
 * Loopbacks held by this server's unfinished sign-ins, by port, oldest first.
 * When every port is taken, a new sign-in replaces the oldest of them instead
 * of failing, so an abandoned browser tab never locks the user out.
 */
type OpenLoopback = {
  /** False while a browser callback is being exchanged: that sign-in is about to finish. */
  replaceable: () => boolean;
  /** Fail the sign-in as replaced and close its loopback. */
  replace: () => Promise<void>;
};

const openLoopbacks = new Map<number, OpenLoopback>();

export const EIGENWELT_SIGN_IN_REPLACED_MESSAGE =
  "This Eigenwelt sign-in was replaced by a newer one. Continue in the browser tab that opened last.";

function base64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

const CALLBACK_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Eigenwelt: connected</title>
<style>body{font-family:system-ui,sans-serif;background:#fefefe;color:#0e0a07;display:grid;place-items:center;min-height:90vh}main{text-align:center}h1{font-weight:500;letter-spacing:-0.04em}p{color:rgba(14,10,7,.55)}</style>
</head><body><main><h1>You're connected.</h1><p>Return to LegalWork. You can close this tab.</p></main></body></html>`;

function callbackErrorHtml(message: string): string {
  const safe = message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Eigenwelt: sign-in failed</title>
<style>body{font-family:system-ui,sans-serif;background:#fefefe;color:#0e0a07;display:grid;place-items:center;min-height:90vh}main{max-width:26rem;text-align:center;padding:0 1rem}h1{font-weight:500;letter-spacing:-0.04em}p{color:rgba(14,10,7,.55);line-height:1.5}</style>
</head><body><main><h1>Sign-in didn&rsquo;t finish.</h1><p>${safe}</p></main></body></html>`;
}

const ENTITLEMENT_FEATURES = new Set([
  "admin_hub",
  "settings_presets",
  "org_management",
  "premium_models",
  "intake",
  "client_mcp",
]);

function toFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Defensively parse the OPTIONAL `entitlements` block from the exchange
 * payload. Returns undefined when the field is absent or too malformed to
 * trust — callers treat that as the free/legacy tier. Never throws.
 */
export function parseEigenweltEntitlements(value: unknown): EigenweltEntitlements | undefined {
  if (!isRecord(value)) return undefined;
  const plan =
    value.plan === "sync" || value.plan === "plus" || value.plan === "pro" || value.plan === "max" ? value.plan : null;
  const subscriptionStatus = typeof value.subscriptionStatus === "string" ? value.subscriptionStatus : null;
  const trialEndsAt =
    typeof value.trialEndsAt === "string" && Number.isFinite(Date.parse(value.trialEndsAt))
      ? value.trialEndsAt
      : null;
  const features = Array.isArray(value.features)
    ? [...new Set(value.features.filter((f): f is string => typeof f === "string" && ENTITLEMENT_FEATURES.has(f)))]
    : [];
  const usageRaw = isRecord(value.usage) ? value.usage : {};
  // Current platforms send the window plus generic names; older ones only the
  // daily names (and enforced a daily allowance).
  const window = usageRaw.window === "month" || usageRaw.window === "week" ? usageRaw.window : "day";
  const allowanceCents = toFiniteNumber(
    usageRaw.allowanceCents,
    toFiniteNumber(usageRaw.dailyAllowanceCents),
  );
  const remainingCents = toFiniteNumber(
    usageRaw.remainingCents,
    toFiniteNumber(usageRaw.dailyRemainingCents),
  );
  // Prefer the server-computed percentage; derive it from cents as a fallback
  // for platforms that don't send one.
  const derivedUsedPercent =
    allowanceCents === 0 ? 0 : ((allowanceCents - remainingCents) / allowanceCents) * 100;
  const usedPercent = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        toFiniteNumber(
          usageRaw.usedPercent,
          toFiniteNumber(usageRaw.dailyUsedPercent, derivedUsedPercent),
        ),
      ),
    ),
  );
  const resetsAt =
    typeof usageRaw.resetsAt === "string" && Number.isFinite(Date.parse(usageRaw.resetsAt))
      ? usageRaw.resetsAt
      : null;
  return {
    plan,
    subscriptionStatus,
    trialEndsAt,
    features,
    seats: toFiniteNumber(value.seats),
    usage: {
      window,
      allowanceCents,
      remainingCents,
      usedPercent,
      resetsAt,
      dailyAllowanceCents: allowanceCents,
      dailyRemainingCents: remainingCents,
      dailyUsedPercent: usedPercent,
      extraUsageEnabled: usageRaw.extraUsageEnabled === true,
      prepaidBalanceCents: toFiniteNumber(usageRaw.prepaidBalanceCents),
    },
  };
}

/**
 * The optional `data` block of sign-in and refresh: where the firm's own data
 * service is and a data token for it. Anything malformed or not HTTPS counts
 * as absent, so the platform stays the destination.
 */
export function parseEigenweltDataAccess(value: unknown): EigenweltDataAccess | null {
  if (!isRecord(value) || typeof value.url !== "string" || typeof value.token !== "string" || !value.token ||
    typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) return null;
  try { return { url: validateEigenweltDataUrl(value.url), token: value.token, expiresAt: value.expiresAt }; }
  catch { return null; }
}

export function parseEigenweltAccountIdentity(value: unknown): EigenweltAccountIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const userId = typeof value.userId === "string" ? value.userId.trim() : "";
  const orgId = typeof value.orgId === "string" ? value.orgId.trim() : "";
  const orgName = typeof value.orgName === "string" ? value.orgName.trim() : "";
  if (!userId || !orgId || !orgName) return undefined;
  return {
    userId,
    userName: typeof value.userName === "string" && value.userName.trim() ? value.userName.trim() : null,
    userEmail: typeof value.userEmail === "string" && value.userEmail.trim() ? value.userEmail.trim() : null,
    orgId,
    orgName,
    ...(typeof value.orgRole === "string" && value.orgRole.trim()
      ? { orgRole: value.orgRole.trim() } : {}),
  };
}

type LoopbackHandler = (req: IncomingMessage, res: ServerResponse, port: number) => void;

async function bindLoopback(handler: LoopbackHandler): Promise<{ server: Server; port: number }> {
  let port = 0;
  const server = createServer((req, res) => handler(req, res, port));
  const bind = async (ports: readonly number[]) => {
    try {
      port = await listenOnLoopback(server, ports);
      return true;
    } catch (error) {
      if (error instanceof LoopbackPortsBusyError) return false;
      throw error;
    }
  };
  if (await bind(eigenweltSignInPorts())) return { server, port };
  // Every port is taken. This server's own unfinished sign-ins give theirs
  // up, oldest first; the new sign-in takes the first port that frees.
  for (const [openPort, loopback] of [...openLoopbacks]) {
    if (!loopback.replaceable()) continue;
    await loopback.replace();
    if (await bind([openPort])) return { server, port };
  }
  // Only other programs can still hold them: on a shared computer, typically
  // other people's LegalWork in the middle of their own sign-ins.
  throw new Error(
    "Sign-in ports are busy. Other LegalWork sign-ins on this computer are using them. Finish or close any open sign-in and try again.",
  );
}

/** The plans the platform's checkout sells (model-api's PlanId). */
export type EigenweltSignInPlan = "sync" | "plus" | "pro" | "max";

export function isEigenweltSignInPlan(value: unknown): value is EigenweltSignInPlan {
  return value === "sync" || value === "plus" || value === "pro" || value === "max";
}

/**
 * Begin a sign-in: bind the loopback, register an in-memory session, and
 * return the interstitial URL for the app to open in the user's browser.
 * The session resolves once the browser callback lands and the platform
 * exchange succeeds; a one-hour timeout tears down the loopback.
 */
export async function startEigenweltSignIn(opts?: {
  /** "sign-in" lands existing users on the platform's sign-in page; the
   *  default lands on sign-up (most app-originated clicks are new users). */
  intent?: "sign-in";
  /** The plan picked on the app's plan screen. A firm without a subscription
   *  lands on that plan's checkout instead of the plan comparison. */
  plan?: EigenweltSignInPlan;
  checkout?: EigenweltCheckoutSelection;
}): Promise<{ sessionId: string; authorizeUrl: string }> {
  const platform = eigenweltPlatformUrl();
  const { verifier, challenge } = generatePkce();
  const state = base64url(randomBytes(24));
  const sessionId = base64url(randomBytes(18));

  let resolvePayload!: (payload: EigenweltSignInPayload) => void;
  let rejectPayload!: (error: Error) => void;
  const result = new Promise<EigenweltSignInPayload>((resolve, reject) => {
    resolvePayload = resolve;
    rejectPayload = reject;
  });
  // A failed flow may settle while nobody is long-polling; keep the rejection
  // from surfacing as an unhandled rejection (pollers still receive it).
  result.catch(() => undefined);

  let settled = false;
  let teardown = () => {};
  // Set once a valid browser callback arrived: the exchange is running, so a
  // newer sign-in must not replace this one.
  let exchanging = false;
  let callbackExchange: { code: string; platform: string; result: Promise<{ ok: true } | { ok: false; message: string }> } | null = null;
  const settleOk = (payload: EigenweltSignInPayload) => {
    if (settled) return;
    settled = true;
    resolvePayload(payload);
  };
  const settleErr = (error: Error) => {
    if (settled) return;
    settled = true;
    rejectPayload(error);
  };

  const exchange = async (
    code: string,
    port: number,
    exchangePlatform: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    const fail = (message: string) => {
      settleErr(new Error(message));
      return { ok: false as const, message };
    };
    try {
      const response = await fetch(`${exchangePlatform}/api/desktop/exchange`, {
        redirect: "error", signal: AbortSignal.timeout(30_000),
        method: "POST",
        headers: { ...LEGALWORK_CLIENT_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ state, code, verifier, port }),
      });
      if (!response.ok) {
        // Surface the platform's reason when it sends one (e.g. the
        // subscription_required refusal for firms without an active trial/sub).
        let detail = "";
        try {
          const body = (await response.json()) as { message?: unknown };
          if (typeof body.message === "string" && body.message.trim()) {
            detail = ` ${body.message.trim()}`;
          }
        } catch {
          // Non-JSON error body — keep the generic message.
        }
        return fail(
          `Eigenwelt sign-in failed: the platform rejected the code exchange (HTTP ${response.status}).${detail}`,
        );
      }
      const payload = (await response.json()) as Partial<EigenweltSignInPayload>;
      if (!payload.apiKey || !payload.baseURL || !Array.isArray(payload.models)) {
        return fail("Eigenwelt sign-in failed: the platform returned an incomplete payload.");
      }
      // Reconstruct explicitly so a legacy payload (no entitlements/platform*)
      // is delivered byte-for-byte, and the optional subscription fields are
      // normalized (never partially-formed) when the platform does send them.
      const delivered: EigenweltSignInPayload = {
        ...(payload.preferredAiProvider === "openai" || payload.preferredAiProvider === "other" ? {preferredAiProvider: payload.preferredAiProvider} : {}),
        apiKey: payload.apiKey,
        baseURL: payload.baseURL,
        models: payload.models,
        ...(payload.orgId ? { orgId: payload.orgId } : {}),
        ...(payload.orgName ? { orgName: payload.orgName } : {}),
      };
      const systemOne = SystemOneConfigurationSchema.safeParse(payload.systemOne);
      if (systemOne.success) delivered.systemOne = systemOne.data;
      const entitlements = parseEigenweltEntitlements(payload.entitlements);
      if (entitlements) delivered.entitlements = entitlements;
      const account = parseEigenweltAccountIdentity(payload.account);
      if (account) delivered.account = account;
      if (typeof payload.platformToken === "string" && payload.platformToken.trim()) {
        delivered.platformToken = payload.platformToken;
      }
      if (typeof payload.accessTokenExpiresAt === "number" && payload.accessTokenExpiresAt > 0) {
        delivered.accessTokenExpiresAt = payload.accessTokenExpiresAt;
      }
      if (typeof payload.refreshToken === "string" && payload.refreshToken.trim()) {
        delivered.refreshToken = payload.refreshToken;
      }
      if (typeof payload.platformURL === "string" && payload.platformURL.trim()) {
        delivered.platformURL = validateEigenweltPlatformUrl(payload.platformURL);
        if (delivered.platformURL !== exchangePlatform) return fail("Eigenwelt sign-in returned a different deployment.");
      }
      if (!delivered.platformURL && exchangePlatform !== eigenweltPlatformUrl()) delivered.platformURL = exchangePlatform;
      const dataAccess = parseEigenweltDataAccess("data" in payload ? payload.data : undefined);
      if (dataAccess) delivered.dataAccess = dataAccess;
      settleOk(delivered);
      return { ok: true };
    } catch {
      return fail("Eigenwelt sign-in failed: could not reach the Eigenwelt platform for the code exchange.");
    }
  };

  const { server, port } = await bindLoopback((req, res, boundPort) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const code = url.searchParams.get("code");
    const receivedState = url.searchParams.get("state");
    const exchangePlatform = eigenweltCallbackPlatform(state, receivedState);
    if (!code || !exchangePlatform) {
      res.writeHead(400, { "Content-Type": "text/plain" }).end("Invalid callback.");
      return;
    }
    // Answer the browser only once the exchange settled — the old
    // "You're connected" page lied whenever the exchange then failed.
    if (callbackExchange && (callbackExchange.code !== code || callbackExchange.platform !== exchangePlatform)) {
      res.writeHead(400, { "Content-Type": "text/plain" }).end("Invalid callback.");
      return;
    }
    exchanging = true;
    // Browser reloads and duplicate redirects share the same exchange. An
    // OAuth code and platform state are single-use; a second exchange could
    // otherwise turn a successful connection into a failure.
    callbackExchange ??= { code, platform: exchangePlatform, result: exchange(code, boundPort, exchangePlatform) };
    const result = callbackExchange.result;
    void (async () => {
      const outcome = await result;
      const html = outcome.ok ? CALLBACK_HTML : callbackErrorHtml(outcome.message);
      res.writeHead(200, { "Content-Type": "text/html" }).end(html);
      teardown();
    })();
  });

  const timeout = setTimeout(() => {
    settleErr(new EigenweltSignInTimeoutError());
    teardown();
  }, EIGENWELT_SIGN_IN_TIMEOUT_MS);
  timeout.unref?.();
  const loopback: OpenLoopback = {
    replaceable: () => !exchanging && !settled,
    replace: () => {
      settleErr(new Error(EIGENWELT_SIGN_IN_REPLACED_MESSAGE));
      clearTimeout(timeout);
      if (openLoopbacks.get(port) === loopback) openLoopbacks.delete(port);
      return new Promise<void>((resolve) => {
        // Resolve on close; the fallback covers a close that never reports back.
        const fallback = setTimeout(resolve, 1_000);
        fallback.unref?.();
        server.close(() => {
          clearTimeout(fallback);
          resolve();
        });
        // An abandoned browser tab may still hold a keep-alive connection.
        server.closeAllConnections?.();
      });
    },
  };
  openLoopbacks.set(port, loopback);
  teardown = () => {
    clearTimeout(timeout);
    if (openLoopbacks.get(port) === loopback) openLoopbacks.delete(port);
    server.close();
  };

  sessions.set(sessionId, { result });

  const authorizeUrl = new URL(`${platform}/desktop/connect`);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("routing_version", "1");
  authorizeUrl.searchParams.set("port", String(port));
  authorizeUrl.searchParams.set("code_challenge", challenge);
  // The platform's middleware routes a signed-out handshake to sign-up by
  // default; explicit sign-in intent (the "already have an account" link)
  // lands on sign-in instead.
  if (opts?.intent === "sign-in") authorizeUrl.searchParams.set("intent", "sign-in");
  // Platforms that predate the hint ignore it and show the plan comparison.
  if (opts?.plan && isEigenweltSignInPlan(opts.plan)) authorizeUrl.searchParams.set("plan", opts.plan);
  if (opts?.plan && isEigenweltSignInPlan(opts.plan) && opts.checkout) {
    authorizeUrl.searchParams.set("confirmed", "1");
    authorizeUrl.searchParams.set("interval", opts.checkout.interval);
    authorizeUrl.searchParams.set("seats", String(opts.checkout.seats));
  }

  return { sessionId, authorizeUrl: authorizeUrl.toString() };
}

/**
 * Long-poll a sign-in session. Resolves early with the exchange payload when
 * the browser flow completes, returns `{pending: true}` after `timeoutMs` so
 * the client can re-poll, and rejects with a clear message on failure.
 * Sessions are single-consume: once the payload (or failure) is delivered,
 * the session is gone.
 */
export async function waitForEigenweltSignIn(
  sessionId: string,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<EigenweltSignInPayload | { pending: true }> {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new Error("Unknown or already-completed Eigenwelt sign-in session. Start the sign-in again.");
  }

  const pendingSentinel = Symbol("pending");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raced = await Promise.race([
      session.result,
      new Promise<typeof pendingSentinel>((resolve) => {
        timer = setTimeout(() => resolve(pendingSentinel), timeoutMs);
      }),
    ]);
    if (raced === pendingSentinel) return { pending: true };
    sessions.delete(sessionId);
    return raced;
  } catch (error) {
    sessions.delete(sessionId);
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Fetch the platform's model manifest (gateway baseURL + model list).
 *
 * With a desktop access token this is the FIRM's list from the authenticated
 * endpoint: models an org admin turned off on the platform are left out, so
 * a refresh never re-adds one. Without a token (the "Paste an API key" path,
 * or a legacy sign-in without tokens) it is the whole public catalog.
 */
export async function fetchEigenweltManifest(options?: {
  platformURL?: string | null;
  platformToken?: string | null;
}): Promise<EigenweltManifest> {
  const platform = options?.platformURL ? validateEigenweltPlatformUrl(options.platformURL) : eigenweltPlatformUrl();
  const token = options?.platformToken?.trim() || null;
  const url = token ? `${platform}/api/desktop/models` : `${platform}/api/public/models`;
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: {
        ...LEGALWORK_CLIENT_HEADERS,
        Accept: "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch {
    throw new Error("Could not reach the Eigenwelt platform.");
  }
  if (token && (response.status === 401 || response.status === 403)) {
    throw new Error(
      "Your Eigenwelt sign-in on this computer is no longer valid. Sign in again to refresh the models.",
    );
  }
  if (!response.ok) {
    throw new Error(`Could not reach the Eigenwelt platform (HTTP ${response.status}).`);
  }
  const payload = (await response.json().catch(() => null)) as
    | { baseURL?: unknown; models?: unknown; systemOne?: unknown }
    | null;
  if (!payload || typeof payload.baseURL !== "string" || !payload.baseURL || !Array.isArray(payload.models)) {
    throw new Error("The Eigenwelt platform returned an invalid models manifest.");
  }
  const systemOne = SystemOneConfigurationSchema.safeParse(payload.systemOne);
  return { baseURL: payload.baseURL, models: payload.models as EigenweltManifestModel[], ...(systemOne.success ? { systemOne: systemOne.data } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Build native V2 models from the gateway's explicit business manifest.
 * Preserve gateway token limits and document capabilities; missing modality
 * metadata retains the native text-only default.
 */
export function buildEigenweltModelsMap(models: EigenweltManifestModel[]): NativeProviderModels {
  return nativeProviderModels(Object.fromEntries(
    models.map((model) => {
      const input = eigenweltInputModalities(model.inputModalities);
      return [
        model.id,
        {
          name: model.name ?? model.id,
          ...nativeGatewayModelControls(model),
          capabilities: { tools: model.toolCall ?? true, reasoning: { supported: model.reasoning ?? false },
            ...(input ? { input, output: ["text"] } : {}) },
          limit: resolveModelLimit({ context: model.contextLength, output: model.maxOutputTokens }).limit,
        },
      ];
    }),
  ));
}

const MODEL_REFRESH_THROTTLE_MS = 10 * 60 * 1000;
const modelRefreshLastRun = new Map<string, number>();

/**
 * Refresh the eigenwelt provider's model list from the platform manifest so
 * models added on the gateway appear on the next app start without
 * re-connecting. No-op when the workspace has no eigenwelt provider block.
 *
 * Fire-and-forget safe: throttled to one attempt per workspace per 10
 * minutes, never throws, and only writes the runtime config when the models
 * map actually changed (an unconditional write would rewrite the runtime
 * config file on every start). Preserves native provider transport settings.
 */
export async function refreshEigenweltProviderModels(
  config: ServerConfig,
  workspaceId: string,
): Promise<boolean> {
  try {
    const runtime = await readRuntimeOpencodeConfig(config, workspaceId);
    const providers = runtime.providers ?? {};
    const eigenwelt = isRecord(providers.eigenwelt) ? providers.eigenwelt : null;
    if (!eigenwelt) return false;

    const now = Date.now();
    const last = modelRefreshLastRun.get(workspaceId) ?? 0;
    if (now - last < MODEL_REFRESH_THROTTLE_MS) return false;
    modelRefreshLastRun.set(workspaceId, now);

    let manifest: EigenweltManifest;
    try {
      manifest = await fetchEigenweltManifest();
    } catch (error) {
      console.debug(
        `eigenwelt model refresh skipped (${workspaceId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    if (!manifest.models.length) return false;

    const nextModels = buildEigenweltModelsMap(manifest.models);
    const currentModels = isRecord(eigenwelt.models) ? eigenwelt.models : {};
    if (JSON.stringify(currentModels) === JSON.stringify(nextModels)) return false;

    await writeRuntimeOpencodeConfig(config, workspaceId, (current) => {
      const currentProviders = current.providers ?? {};
      const currentEigenwelt = isRecord(currentProviders.eigenwelt) ? currentProviders.eigenwelt : null;
      // Disconnected while we were fetching — leave the config alone.
      if (!currentEigenwelt) return current;
      return {
        ...current,
        providers: {
          ...currentProviders,
          eigenwelt: { ...currentEigenwelt, models: nextModels },
        },
      };
    });
    return true;
  } catch (error) {
    console.debug(
      `eigenwelt model refresh failed (${workspaceId}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
