// The frame an app runs in. The host (apps/app) renders
//   <iframe sandbox={APP_FRAME_SANDBOX} srcDoc={appFrameDocument(app.permissions.internet)} />
// and answers the frame's `boot` notice with an AppBridgeBoot message. Keep
// this module free of React and of anything app-specific: the document is a
// constant (one per network policy), so no app or library text is ever parsed as HTML.
import { APP_BRIDGE, APP_START_GLOBAL } from "@legalwork/types/apps";

/**
 * Scripts, and forms so that submit events fire (form-action 'none' still
 * blocks every real submission). No allow-same-origin: the frame has an opaque
 * origin and reaches neither the app window, its storage nor the local server.
 */
export const APP_FRAME_SANDBOX = "allow-scripts allow-forms";

/**
 * Nothing loads from a URL. Scripts come from the boot message as blobs of the
 * frame's own; images, fonts and media only as data or blob. The only thing
 * that differs between apps is connect-src: no network at all, or requests
 * over HTTPS for an app whose app.json sets permissions.internet.
 */
const frameCsp = (connect: string) => [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  `connect-src ${connect}`,
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** An app without permissions.internet: no network at all. */
export const APP_FRAME_CSP = frameCsp("'none'");
/** An app with permissions.internet: fetch, XMLHttpRequest, WebSocket and EventSource over HTTPS (and WSS), nothing else. */
export const APP_FRAME_INTERNET_CSP = frameCsp("https: wss:");

// Runs before anything else in the frame. It trusts only its parent window.
const BOOTSTRAP = `(() => {
  const host = window.parent;
  const send = (message) => host.postMessage({ lw: ${APP_BRIDGE}, ...message }, "*");
  const fail = (code, message) => send({ notice: "issue", issue: { severity: "error", code, message } });
  const run = (source) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const script = document.createElement("script");
    script.src = url;
    script.onload = () => { URL.revokeObjectURL(url); resolve(); };
    script.onerror = () => { URL.revokeObjectURL(url); reject(new Error("A script of the app could not be loaded.")); };
    document.head.appendChild(script);
  });
  let booted = false;
  window.addEventListener("message", async (event) => {
    if (event.source !== host || booted) return;
    const boot = event.data && event.data.lw === ${APP_BRIDGE} ? event.data.boot : null;
    if (!boot) return;
    booted = true;
    try {
      document.documentElement.dataset.theme = boot.context.theme;
      document.documentElement.lang = boot.context.locale;
      const styles = document.createElement("style");
      styles.textContent = boot.styles;
      document.head.appendChild(styles);
      const theme = document.createElement("style");
      theme.type = "text/tailwindcss";
      theme.textContent = boot.theme;
      document.head.appendChild(theme);
      for (const source of boot.scripts) await run(source);
      await run(boot.code);
      const start = window.${APP_START_GLOBAL};
      if (typeof start !== "function") throw new Error("The app runtime did not load.");
      start(boot.entry, boot.context);
    } catch (error) {
      fail("app_boot", error instanceof Error ? error.message : String(error));
    }
  });
  window.addEventListener("error", (event) => { if (!window.${APP_START_GLOBAL}) fail("app_boot", event.message || "The app could not start."); });
  send({ notice: "boot" });
})();`;

const frameDocument = (csp: string) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body, #root { height: 100%; margin: 0; } body { background: transparent; }</style>
</head>
<body>
<div id="root"></div>
<script>${BOOTSTRAP}</script>
</body>
</html>`;

export const APP_FRAME_DOCUMENT = frameDocument(APP_FRAME_CSP);
export const APP_FRAME_INTERNET_DOCUMENT = frameDocument(APP_FRAME_INTERNET_CSP);

/** The frame's document for an app: with HTTPS requests only when its app.json sets permissions.internet. */
export const appFrameDocument = (internet: boolean) => (internet ? APP_FRAME_INTERNET_DOCUMENT : APP_FRAME_DOCUMENT);
