/**
 * Production manager for the LegalWork Office add-ins (Word/Excel/PowerPoint).
 *
 * Owns everything the "Office Add-ins" settings tab drives:
 *  - per-app install state (word/excel/powerpoint), persisted in userData and
 *    read by startLegalworkServer so the HTTPS listener comes up on every
 *    launch while at least one app is installed,
 *  - a per-install, localhost-constrained CA + leaf certificate (shared by
 *    all apps; created on first install, removed with the last uninstall),
 *  - OS trust-store install/removal of that CA,
 *  - manifest install/removal per Office app.
 *
 * Everything OS-specific (trust store, manifest registration, app detection
 * and launch) lives in office-addin-platform.mjs; this module owns state,
 * certificates, manifest building, and orchestration. Supported platforms
 * are macOS and Windows — elsewhere the backend is null and status reports
 * `supported: false`.
 *
 * Privileged steps (trust store) shell out to platform tools and surface a
 * single OS prompt. Operations return structured results with per-step
 * outcomes and real error details; failures also log to the main console.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  caFingerprint,
  ensureLocalCert,
  leafCertValid,
  officeAddinCertToolAvailable,
} from "./office-addin-cert.mjs";
import { createOfficeAddinPlatformBackend } from "./office-addin-platform.mjs";

function logError(message) {
  console.error(`[office-addin] ${message}`);
}

/**
 * @param {object} deps
 * @param {import("electron").App} deps.app
 * @param {() => string | null} deps.locateServerDist  Directory holding the built server (word-addin.js), or null.
 * @param {() => string | null} deps.locatePaneDist    Directory holding the built task pane bundle, or null.
 * @param {() => void} [deps.onTrustStoreChanged] Host-only transport invalidation after a successful explicit OS trust change.
 * @param {() => Promise<unknown>} deps.applyListenerState  Turn the add-in listener on or off in the running server.
 */
export function createOfficeAddinManager({ app, locateServerDist, locatePaneDist, applyListenerState, onTrustStoreChanged }) {
  const userDataDir = app.getPath("userData");
  const certDir = join(userDataDir, "office-addin-certs");
  const statePath = join(userDataDir, "office-addins.json");

  function certPaths() {
    return {
      caCertPath: join(certDir, "legalwork-local-ca.crt"),
      leafCertPath: join(certDir, "localhost.crt"),
      leafKeyPath: join(certDir, "localhost.key"),
    };
  }

  const backend = createOfficeAddinPlatformBackend({ userDataDir, certPaths: certPaths() });
  // Runtime facts of the current launch: the port the listener actually
  // bound, and the stored port it had to leave because it was taken.
  let listenerPort = null;
  let portMovedFrom = null;

  async function unsupportedResult(steps = []) {
    return {
      ok: false,
      error: "The Office add-in installer supports macOS and Windows only.",
      steps,
      status: await status(),
    };
  }

  function emptyApps() {
    return { word: false, excel: false, powerpoint: false };
  }

  function readState() {
    try {
      const raw = readFileSync(statePath, "utf8");
      const parsed = JSON.parse(raw);
      const apps = emptyApps();
      if (parsed.apps && typeof parsed.apps === "object") {
        for (const id of Object.keys(apps)) {
          apps[id] = parsed.apps[id] === true;
        }
      } else if (parsed.enabled === true) {
        // Legacy single-switch state: treat as "all apps installed".
        for (const id of Object.keys(apps)) apps[id] = true;
      }
      return {
        apps,
        // The port written into this user's manifests; null until first install.
        port: Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536 ? parsed.port : null,
        installedAt: Number.isFinite(parsed.installedAt) ? parsed.installedAt : null,
      };
    } catch {
      return { apps: emptyApps(), port: null, installedAt: null };
    }
  }

  function writeState(next) {
    mkdirSync(userDataDir, { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  }

  function anyEnabled(state) {
    return Object.values(state.apps).some(Boolean);
  }

  async function loadServerModule() {
    const dist = locateServerDist?.();
    if (!dist) return null;
    const modulePath = join(dist, "word-addin.js");
    if (!existsSync(modulePath)) return null;
    return import(pathToFileURL(modulePath).href);
  }

  /**
   * The stored port, or this user's own preferred port for a first install.
   * Terminal servers share loopback between sessions, so a port common to
   * all users would make one user's Office reach another user's LegalWork.
   */
  async function resolvePort(state) {
    return state.port ?? (await loadServerModule())?.preferredLoopbackPort?.("officeAddin") ?? null;
  }

  /**
   * Server config the embedded server should launch with. Null when no app is
   * installed or the certificate is missing, so the listener stays off.
   */
  async function serverConfig() {
    const state = readState();
    if (!anyEnabled(state)) return null;
    const { leafCertPath, leafKeyPath } = certPaths();
    if (!existsSync(leafCertPath) || !existsSync(leafKeyPath)) return null;
    const distPath = locatePaneDist?.() ?? undefined;
    const port = await resolvePort(state);
    return {
      wordAddin: true,
      ...(port ? { wordAddinPort: port } : {}),
      wordAddinCert: leafCertPath,
      wordAddinKey: leafKeyPath,
      ...(distPath ? { wordAddinDist: distPath } : {}),
    };
  }

  // ── Manifests ─────────────────────────────────────────────────────────
  async function buildManifest(port, host) {
    const serverModule = port ? await loadServerModule() : null;
    if (!serverModule) return null;
    const { buildWordAddinManifest, loadOfficeConnectionToken } = serverModule;
    const version = typeof app.getVersion === "function" ? `${app.getVersion()}.0` : undefined;
    return buildWordAddinManifest({
      baseUrl: `https://localhost:${port}`,
      connectionToken: await loadOfficeConnectionToken(certPaths().leafKeyPath),
      version,
      ...(host ? { host } : {}),
    });
  }

  /**
   * Called after every server start with the port the add-in listener bound
   * (null when it is off). Stores a changed port and rewrites the manifests,
   * which also refreshes existing installations on upgrade without a
   * confirmation step. Office reads a manifest when it starts, so a moved
   * port needs an Office restart; status() reports it for the settings tab.
   */
  async function syncListenerPort(boundPort) {
    listenerPort = boundPort ?? null;
    const state = readState();
    if (!anyEnabled(state) || !listenerPort) return;
    if (listenerPort !== state.port) {
      if (state.port) {
        portMovedFrom = state.port;
        console.warn(`[office-addin] port ${state.port} is in use, possibly by another user on this computer; moved to port ${listenerPort}`);
      }
      writeState({ ...state, port: listenerPort });
    }
    await refreshManifests();
  }

  async function refreshManifests() {
    if (!backend) return;
    const state = readState();
    for (const [appId, enabled] of Object.entries(state.apps)) {
      if (!enabled) continue;
      try {
        const manifest = await buildManifest(state.port, backend.manifestHost(appId));
        if (!manifest) throw new Error("Office add-in server bundle is missing");
        const written = await backend.writeManifest(appId, manifest);
        if (!written.ok) throw new Error(written.error);
      } catch (error) {
        // A removed Office app or unwritable manifest must not block LegalWork.
        logError(`Could not refresh ${appId} manifest: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // ── Shared install pieces ─────────────────────────────────────────────
  async function ensureCertAndTrust(steps) {
    try {
      const { leafCertPath, caCertPath } = await ensureLocalCert(certDir);
      const valid = leafCertValid(leafCertPath, caCertPath);
      steps.push({ step: "certificate", ok: valid });
      if (!valid) return "The generated certificate did not validate against its CA.";
    } catch (error) {
      const detail = String(error?.message ?? error);
      steps.push({ step: "certificate", ok: false, error: detail });
      logError(`certificate generation failed: ${detail}`);
      return `Certificate generation failed: ${detail}`;
    }

    if (await backend.caTrusted()) {
      steps.push({ step: "trust", ok: true, skipped: true });
      return null;
    }
    const trust = await backend.trustCa();
    steps.push({ step: "trust", ok: trust.ok, ...(trust.error ? { error: trust.error } : {}) });
    if (!trust.ok) {
      logError(`trust step failed: ${trust.error}`);
      return `Could not trust the certificate: ${trust.error}`;
    }
    onTrustStoreChanged?.();
    return null;
  }

  async function applyListener(steps) {
    try {
      await applyListenerState();
      steps.push({ step: "listener", ok: true });
    } catch (error) {
      const detail = String(error?.message ?? error);
      steps.push({ step: "listener", ok: false, error: detail });
      logError(`add-in listener update failed: ${detail}`);
    }
  }

  // ── Public API ────────────────────────────────────────────────────────
  async function status() {
    const state = readState();
    const { caCertPath, leafCertPath } = certPaths();
    const [listed, certTrusted] = await Promise.all([backend?.listApps() ?? [], backend?.caTrusted() ?? false]);
    const noneFound = !listed.some((entry) => entry.installed);
    if (backend && noneFound) {
      logError(`no Office app found: ${listed.map((entry) => [entry.id, entry.missing?.reason, entry.missing?.detail].filter(Boolean).join(" ")).join("; ")}`);
    }
    const apps = listed.map((entry) => ({
      id: entry.id,
      label: entry.label,
      installed: entry.installed,
      enabled: state.apps[entry.id] === true,
      manifestInstalled: entry.manifestInstalled,
    }));
    return {
      supported: backend != null,
      platform: platform(),
      toolAvailable: officeAddinCertToolAvailable(),
      enabled: anyEnabled(state),
      port: listenerPort ?? state.port,
      listenerRunning: listenerPort !== null,
      portMovedFrom,
      installedAt: state.installedAt,
      certPresent: existsSync(leafCertPath),
      certTrusted,
      caFingerprint: caFingerprint(caCertPath),
      paneBundlePresent: Boolean(locatePaneDist?.() && existsSync(join(locatePaneDist(), "taskpane.html"))),
      apps,
      notFoundReason: noneFound ? listed[0]?.missing?.reason ?? null : null,
    };
  }

  /** @param {"word" | "excel" | "powerpoint"} appId */
  async function install(appId) {
    const steps = [];
    if (!backend) return unsupportedResult(steps);
    const target = (await backend.listApps()).find((entry) => entry.id === appId) ?? null;
    if (!target) {
      return { ok: false, error: `Unknown Office app: ${appId}`, steps, status: await status() };
    }
    if (!target.installed) {
      return { ok: false, error: `${target.label} is not installed on this machine.`, steps, status: await status() };
    }
    // Checked before any cert/trust work so unsupported Office variants
    // (e.g. Microsoft Store installs) fail fast without OS prompts.
    if (target.unsupportedReason) {
      return { ok: false, error: target.unsupportedReason, steps, status: await status() };
    }
    if (!officeAddinCertToolAvailable()) {
      return { ok: false, error: "OpenSSL is required to generate the certificate but was not found.", steps, status: await status() };
    }

    const state = readState();

    const certError = await ensureCertAndTrust(steps);
    if (certError) {
      return { ok: false, steps, status: await status(), error: certError };
    }

    state.port = await resolvePort(state);
    const manifest = await buildManifest(state.port, backend.manifestHost(appId));
    if (!manifest) {
      const detail = "Could not build the add-in manifest (server bundle missing).";
      steps.push({ step: "manifest", ok: false, error: detail });
      logError(detail);
      return { ok: false, steps, status: await status(), error: detail };
    }
    const written = await backend.writeManifest(appId, manifest);
    steps.push({ step: "manifest", ok: written.ok, ...(written.error ? { error: written.error } : {}) });
    if (!written.ok) {
      logError(written.error);
      return { ok: false, steps, status: await status(), error: written.error };
    }

    state.apps[appId] = true;
    writeState({ ...state, installedAt: state.installedAt ?? Date.now() });
    await applyListener(steps);

    return { ok: true, steps, status: await status() };
  }

  /** @param {"word" | "excel" | "powerpoint"} appId */
  async function uninstall(appId) {
    const steps = [];
    if (!backend) return unsupportedResult(steps);
    const target = (await backend.listApps()).find((entry) => entry.id === appId) ?? null;
    if (!target) {
      return { ok: false, error: `Unknown Office app: ${appId}`, steps, status: await status() };
    }

    const state = readState();
    const nextApps = { ...state.apps, [appId]: false };
    const lastOne = !Object.values(nextApps).some(Boolean);

    if (lastOne) {
      // Last app: remove the trust-store entry FIRST, before touching any
      // other state. If the user denies the OS prompt, abort with
      // everything intact instead of stranding a trusted CA in the store.
      const untrust = await backend.untrustCa();
      steps.push({ step: "trust", ok: untrust.ok, ...(untrust.error ? { error: untrust.error } : {}) });
      if (!untrust.ok) {
        logError(`untrust failed: ${untrust.error}`);
        return {
          ok: false,
          steps,
          status: await status(),
          error: `The certificate was not removed (${untrust.error}). Nothing was uninstalled.`,
        };
      }
      onTrustStoreChanged?.();
      rmSync(certDir, { recursive: true, force: true });
      steps.push({ step: "certificate", ok: true });
    }

    const removed = await backend.removeManifest(appId);
    steps.push({ step: "manifest", ok: removed.ok, ...(removed.error ? { error: removed.error } : {}) });
    if (!removed.ok) {
      logError(removed.error);
      return { ok: false, steps, status: await status(), error: removed.error };
    }

    writeState({ apps: nextApps, port: state.port, installedAt: lastOne ? null : state.installedAt });
    await applyListener(steps);

    return { ok: true, steps, status: await status() };
  }

  /** @param {"word" | "excel" | "powerpoint"} appId */
  async function openApp(appId) {
    if (!backend) {
      return { ok: false, error: "The Office add-in installer supports macOS and Windows only." };
    }
    return backend.openApp(appId);
  }

  return { readState, serverConfig, syncListenerPort, status, install, uninstall, openApp };
}
