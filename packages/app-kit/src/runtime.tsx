// The kit's runtime: the last of boot.scripts in an app's frame. It defines
// the two globals the compiled app and the frame's bootstrap call, renders the
// app inside the kit's providers, and reports to LegalWork what goes wrong.
import type { AppIssue } from "@legalwork/types/apps";
import * as React from "react";
import { Component, type ComponentType, type ReactNode, useEffect } from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { createRoot } from "react-dom/client";
import { answerAgent } from "./agent/use";
import { connect, notify, onAsk, onHostEvent } from "./bridge";
import { captureConsole } from "./console";
import { Button } from "./components/controls";
import { Alert } from "./components/layout";
import { useStrings } from "./i18n";
import * as kit from "./index";
import { reportIssue } from "./issues";
import { APP_MODULES_GLOBAL, APP_START_GLOBAL, resolveAppImport } from "./protocol";
import { KitProviders } from "./providers";
import { setContext } from "./sdk/context";
import { store } from "./sdk/store";
import type { AppContext } from "./types";

type Factory = (require: (specifier: string) => unknown, module: { exports: unknown }, exports: unknown) => void;
type Definition = { kind: "code"; factory: Factory } | { kind: "json"; value: unknown } | { kind: "style"; css: string };

/** What an app's `require` gets besides its own files. */
const PROVIDED: Record<string, unknown> = { react: React, "react/jsx-runtime": jsxRuntime, "@legalwork/app-kit": kit };

const definitions = new Map<string, Definition>();
const modules = new Map<string, { exports: unknown }>();

// --- Where an error happened ------------------------------------------------------------------
// The app's modules arrive as one script. Each define() notes the line it is
// called from, so a line of that script names a module and a line in it
// (the compiler keeps every statement on its line).

const RUNTIME_URL = document.currentScript instanceof HTMLScriptElement ? document.currentScript.src : "";
const FRAME = /(blob:\S+?):(\d+):\d+/g;
let codeUrl = "";
const starts: { line: number; path: string }[] = [];

function frames(stack: string): { url: string; line: number }[] {
  return [...stack.matchAll(FRAME)].flatMap((match) => (match[1] && match[1] !== RUNTIME_URL ? [{ url: match[1], line: Number(match[2]) }] : []));
}

function noteStart(path: string): void {
  const caller = frames(new Error().stack ?? "")[0];
  if (!caller || (codeUrl && caller.url !== codeUrl)) return;
  codeUrl = caller.url;
  starts.push({ line: caller.line, path });
}

/** The module and line a stack (or a script URL and line) points into. */
function locate(url: string, line: number): Pick<AppIssue, "file" | "line"> {
  if (!codeUrl || url !== codeUrl) return {};
  const start = starts.findLast((candidate) => candidate.line <= line);
  const definition = start && definitions.get(start.path);
  return start && definition?.kind === "code" ? { file: start.path, line: line - start.line + 1 } : {};
}

function locateError(error: unknown): Pick<AppIssue, "file" | "line"> {
  const stack = error instanceof Error ? error.stack ?? "" : "";
  const frame = frames(stack).find((candidate) => candidate.url === codeUrl);
  return frame ? locate(frame.url, frame.line) : {};
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return typeof error === "string" ? error : JSON.stringify(error) ?? String(error);
}

function failure(code: string, summary: string, error: unknown, hint?: string): AppIssue {
  return { severity: "error", code, message: `${summary} ${errorText(error)}`, ...locateError(error), ...(hint ? { hint } : {}) };
}

// --- Modules ----------------------------------------------------------------------------------

class ModuleNotFound extends Error {
  constructor(from: string, specifier: string) {
    super(`${from} imports "${specifier}", which is not a file of the app nor one of: ${Object.keys(PROVIDED).join(", ")}.`);
    this.name = "ModuleNotFound";
  }
}

function requireFrom(from: string): (specifier: string) => unknown {
  return (specifier) => {
    if (Object.hasOwn(PROVIDED, specifier)) return PROVIDED[specifier];
    const path = resolveAppImport(from, String(specifier), definitions);
    if (!path) throw new ModuleNotFound(from, String(specifier));
    return load(path);
  };
}

/** CommonJS: a module is cached before it runs, so a circular import gets what is exported so far. */
function load(path: string): unknown {
  const known = modules.get(path);
  if (known) return known.exports;
  const definition = definitions.get(path);
  if (!definition) throw new Error(`${path} is not a file of the app.`);
  const module: { exports: unknown } = { exports: {} };
  modules.set(path, module);
  if (definition.kind === "json") module.exports = definition.value;
  else if (definition.kind === "style") {
    const style = document.createElement("style");
    style.dataset.module = path;
    style.textContent = definition.css;
    document.head.appendChild(style);
  } else {
    try {
      definition.factory.call(module.exports, requireFrom(path), module, module.exports);
    } catch (error) {
      modules.delete(path);
      throw error;
    }
  }
  return module.exports;
}

const registry = {
  define(path: string, factory: Factory): void {
    noteStart(path);
    definitions.set(path, { kind: "code", factory });
  },
  json(path: string, value: unknown): void {
    noteStart(path);
    definitions.set(path, { kind: "json", value });
  },
  style(path: string, css: string): void {
    noteStart(path);
    definitions.set(path, { kind: "style", css });
  },
};

// --- Rendering --------------------------------------------------------------------------------

function isComponent(value: unknown): value is ComponentType {
  // A function or class, or what memo(), forwardRef() and lazy() return.
  return typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);
}

function entryComponent(exports: unknown): unknown {
  if (isComponent(exports)) return exports;
  return typeof exports === "object" && exports !== null && "default" in exports ? exports.default : undefined;
}

function Problem({ title, onRetry }: { title: string; onRetry?: () => void }) {
  const t = useStrings();
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-md">
        <Alert tone="warning" title={title}>
          <span>{t.crashBody}</span>
          {onRetry && <Button variant="outline" size="sm" icon="refresh-cw" onClick={onRetry}>{t.retry}</Button>}
        </Alert>
      </div>
    </div>
  );
}

function CrashCard({ onRetry }: { onRetry: () => void }) {
  return <Problem title={useStrings().crashTitle} onRetry={onRetry} />;
}

function EntryCard() {
  return <Problem title={useStrings().entryTitle} />;
}

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    reportIssue(failure("app_render", "The app failed while rendering:", error,
      "Fix the component at this line. A render must not throw: check for values that can be missing (records still loading, empty fields)."));
  }

  render() {
    return this.state.failed ? <CrashCard onRetry={() => this.setState({ failed: false })} /> : this.props.children;
  }
}

let readySent = false;

/** Rendered after the app: its effect runs once the app's first render committed without failing. */
function Ready() {
  useEffect(() => {
    if (readySent) return;
    readySent = true;
    // The frame's Tailwind compiler styles the app's own classes in a microtask after the commit; a task later they are on screen.
    setTimeout(() => {
      delete document.documentElement.dataset.lwStarting;
      notify({ notice: "ready" });
    }, 0);
  }, []);
  return null;
}

function applyContext(context: AppContext): void {
  setContext(context);
  document.documentElement.dataset.theme = context.theme;
  document.documentElement.lang = context.locale;
}

let started = false;

function start(entry: string, context: AppContext): void {
  if (started) return;
  started = true;
  applyContext(context);
  document.documentElement.dataset.lwStarting = "";
  const container = document.getElementById("root");
  if (!container) return;
  const root = createRoot(container, {
    // Only what the boundary cannot catch: a failure of the kit's own frame around the app.
    onUncaughtError: (error) => reportIssue(failure("app_render", "The app failed while rendering:", error)),
  });
  let App: unknown;
  try {
    App = entryComponent(load(entry));
  } catch (error) {
    reportIssue(failure("app_entry", `${entry} could not be loaded:`, error,
      "Fix the error in this file or in a file it imports. Code at the top level of a module runs when the app starts."));
    root.render(<KitProviders><EntryCard /></KitProviders>);
    return;
  }
  if (!isComponent(App)) {
    reportIssue({
      severity: "error", code: "app_entry", message: `${entry} has no default export that is a React component.`, file: entry,
      hint: "Export the app's root component as the default export: export default function App() { … }",
    });
    root.render(<KitProviders><EntryCard /></KitProviders>);
    return;
  }
  root.render(
    <KitProviders>
      <Boundary>
        <App />
        <Ready />
      </Boundary>
    </KitProviders>,
  );
}

// --- What else can go wrong -------------------------------------------------------------------

// Before the app's code runs: what it logs while it starts is heard too.
captureConsole();

/** Whether the frame may make requests over HTTPS: its own policy says so when the app's app.json sets permissions.internet. */
const internet = /(?:^|;)\s*connect-src\s+https:/.test(document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? "");

/**
 * Without internet access, whatever its reason, a fetch fails because the frame has no network; the policy report
 * says so better. With it, a failed fetch (the service is down or does not answer apps) is the app's to handle.
 */
const blockedFetch = (reason: unknown) => !internet && reason instanceof TypeError && /fetch/i.test(reason.message);

window.addEventListener("error", (event) => {
  const error: unknown = event.error ?? event.message;
  const at = event.error instanceof Error ? locateError(event.error) : locate(event.filename, event.lineno);
  reportIssue({ ...failure("app_error", "The app ran into an error:", error,
    "Find what throws at this line, for example in an event handler or a timer, and handle the case."), ...at });
});

window.addEventListener("unhandledrejection", (event) => {
  const reason: unknown = event.reason;
  // A test mount refuses every write by design; that is not the app's fault.
  if ((reason instanceof kit.AppError && reason.code === "dry_run") || blockedFetch(reason)) return;
  reportIssue(failure("app_rejection", "A promise of the app failed and nothing handled it:", reason,
    "Catch the error (try/catch around await, or .catch()) and show the user what went wrong, for example with an Alert or ui.toast()."));
});

document.addEventListener("securitypolicyviolation", (event) => {
  const target = event.blockedURI;
  const network = /^(https?|wss?|ftp):/i.test(target);
  const request = event.effectiveDirective === "connect-src";
  reportIssue({
    severity: "error",
    code: network ? "network_blocked" : "app_blocked",
    message: !network
      ? `The app did something its frame does not allow: ${event.effectiveDirective} blocked ${target || "it"}.`
      : !request
        ? `The app tried to load ${target} (${event.effectiveDirective}). Apps load scripts, styles, fonts, images and media only from their own files.`
        : internet
          ? `The app tried to reach ${target}. Apps reach the internet over HTTPS only.`
          : `The app tried to reach ${target}. It has no internet access.`,
    ...locate(event.sourceFile, event.lineNumber),
    hint: !network
      ? "Apps run without eval, new Function, remote scripts or remote styles. Write the code into the app's files."
      : !request
        ? "Put images and other files into the app's folder and import them, or embed them as data: URLs. To show something from another service, request it with fetch (needs permissions.internet) and show it as a blob: URL."
        : internet
          ? "Use the service's https:// address."
          : "If the app needs another service's data, set \"internet\": true under permissions in app.json and register the app again; the member sees that in the App Store. A request that needs an API key goes through web.fetch with the key declared under secrets. Back Office records come through db from @legalwork/app-kit.",
  });
});

// The frame's document has no address of its own, so the browser would take a
// link as a navigation of the frame to the app window's address. Nothing in an
// app navigates: a link to a place in the app scrolls there, a link to a Back
// Office record opens the record, and any other link stays where it is.
document.addEventListener("click", (event) => {
  if (event.defaultPrevented || !(event.target instanceof Element)) return;
  const href = event.target.closest("a[href]")?.getAttribute("href");
  if (href === null || href === undefined) return;
  event.preventDefault();
  if (href.startsWith("#")) {
    let name = href.slice(1);
    try { name = decodeURIComponent(name); } catch { /* as written */ }
    const target = name ? document.getElementById(name) ?? document.getElementsByName(name)[0] : document.documentElement;
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const record = /^legalwork:\/\/app\/back-office\/([a-zA-Z][a-zA-Z0-9_-]*)\?record=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i.exec(href);
  if (record?.[1] && record[2]) kit.ui.openRecord(record[1], record[2]);
});

onHostEvent((event) => {
  if (event.event === "db.changed") store.changed(event.areas);
  else applyContext(event.context);
});

onAsk(answerAgent);
connect();
Reflect.set(window, APP_MODULES_GLOBAL, registry);
Reflect.set(window, APP_START_GLOBAL, start);
