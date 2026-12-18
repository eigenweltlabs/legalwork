import type { Plugin } from "@opencode/plugin";
import { bundledTools } from "./legalwork-catalog.js";

/**
 * Several LegalWork plugins loaded as one engine plugin.
 *
 * The engine imports, evaluates and activates every configured plugin
 * separately, and again for every project: with 36 plugin bundles that was
 * 5-6 s for the first project and 2 s for each further one. A combined plugin
 * runs the same plugin modules' setups, in the configured order, inside one
 * engine plugin. What each plugin registers (hooks, tools, agents, commands,
 * RPC) is unchanged; only the number of engine plugins drops.
 *
 * Options: `{ plugins: [{ id, options? }] }` lists which of the bundled
 * plugins run, in which order, with each plugin's own options (the options it
 * had as a separate engine plugin). Without options every bundled plugin runs.
 *
 * Isolation: a plugin whose setup throws is reported on stderr, everything it
 * registered before the error is disposed, and the remaining plugins start
 * normally (as the engine does for a failing separate plugin).
 *
 * Deduplication: a plugin listed by two combined plugins (the mandatory list
 * repeats some guards so an authored document cannot remove them) starts once
 * per project, from the first combined plugin, as the engine does for a
 * package configured twice. "Per project" means per loaded engine location:
 * the engine gives all plugins of one location load the same `ctx.location`
 * object and a new one when it loads the location again (measured on the
 * released engine). A reload can start before the previous load is disposed,
 * so the record must not be keyed by the folder alone.
 */
type Entry = { id: string; options: Record<string, unknown> };
type Disposable = { dispose: () => unknown };

const STARTED = Symbol.for("legalwork.plugins.combined-started.v2");
const FAILURES = Symbol.for("legalwork.plugins.combined-failures.v1");

/** Plugins started for one location load (keyed by that load's `ctx.location` object). */
function startedFor(location: object): Set<string> {
  const existing: unknown = Reflect.get(globalThis, STARTED);
  const loads = existing instanceof WeakMap ? existing : new WeakMap<object, Set<string>>();
  if (loads !== existing) Reflect.set(globalThis, STARTED, loads);
  const known: unknown = loads.get(location);
  if (known instanceof Set) return known;
  const created = new Set<string>();
  loads.set(location, created);
  return created;
}

/** Plugin start failures of this engine process, newest last (for diagnostics and tests). */
export function combinedPluginFailures(): Array<{ id: string; directory: string; message: string }> {
  const existing: unknown = Reflect.get(globalThis, FAILURES);
  if (Array.isArray(existing)) return existing;
  const created: Array<{ id: string; directory: string; message: string }> = [];
  Reflect.set(globalThis, FAILURES, created);
  return created;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entries(options: unknown): Entry[] {
  const list = isRecord(options) ? options.plugins : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap(item => isRecord(item) && typeof item.id === "string"
    ? [{ id: item.id, options: isRecord(item.options) ? item.options : {} }] : []);
}

function isDisposable(value: unknown): value is Disposable {
  return isRecord(value) && typeof value.dispose === "function";
}

/** The context one inner plugin sees: its own options, and a record of what it registers. */
function innerContext(ctx: Plugin.Context, options: Record<string, unknown>, registered: Disposable[]): Plugin.Context {
  const domains = new Map<PropertyKey, unknown>();
  const track = (result: unknown) => {
    if (result instanceof Promise) return result.then(value => { if (isDisposable(value)) registered.push(value); return value; });
    if (isDisposable(result)) registered.push(result);
    return result;
  };
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "options") return options;
      const value: unknown = Reflect.get(target, property);
      if (!isRecord(value)) return value;
      const cached = domains.get(property);
      if (cached) return cached;
      const domain = new Proxy(value, {
        get(inner, key) {
          const member: unknown = Reflect.get(inner, key);
          if (typeof member !== "function") return member;
          return (...args: unknown[]) => track(Reflect.apply(member, inner, args));
        },
      });
      domains.set(property, domain);
      return domain;
    },
  });
}

export function combinedPlugin(id: string, modules: readonly Plugin.Plugin[]): Plugin.Plugin {
  const byId = new Map(modules.map(module => [module.id, module]));
  return {
    id,
    async setup(ctx) {
      const directory = ctx.location?.directory ?? "";
      // Without a location object (never the case in the engine) nothing is shared.
      const started = startedFor(isRecord(ctx.location) ? ctx.location : {});
      const tools = new Set<string>();
      const cleanups: Array<{ key: string; cleanup?: () => unknown }> = [];
      // Without a list (a plain package reference in a shared document), every
      // bundled plugin runs in bundle order with no options of its own.
      const configured = isRecord(ctx.options) && Array.isArray(ctx.options.plugins) ? entries(ctx.options) : modules.map(module => ({ id: module.id, options: {} }));
      for (const entry of configured) {
        const plugin = byId.get(entry.id);
        if (!plugin || !("setup" in plugin) || typeof plugin.setup !== "function") {
          console.error(`[${id}] ${entry.id} is not part of this plugin bundle`);
          continue;
        }
        const key = entry.id;
        if (started.has(key)) continue;
        started.add(key);
        const registered: Disposable[] = [];
        const begin = performance.now();
        try {
          const inner = innerContext(ctx, entry.options, registered);
          bundledTools.set(inner, tools);
          const cleanup = await plugin.setup(inner);
          // Diagnostics only (lab measurements): per-plugin start time on stderr.
          if (process.env.LEGALWORK_PLUGIN_TIMING) console.error(JSON.stringify({ combined: id, plugin: entry.id, ms: Math.round(performance.now() - begin), directory }));
          cleanups.push({ key, cleanup: typeof cleanup === "function" ? cleanup : undefined });
        } catch (error) {
          for (const registration of registered.reverse()) await Promise.resolve(registration.dispose()).catch(() => {});
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[${id}] ${entry.id} failed to start: ${message}`);
          combinedPluginFailures().push({ id: entry.id, directory, message });
          started.delete(key);
        }
      }
      return async () => {
        for (const { key, cleanup } of cleanups.reverse()) {
          // The engine disposes everything registered through this engine
          // plugin when it unloads, as it would for the separate plugins.
          try { if (cleanup) await cleanup(); } catch (error) {
            console.error(`[${id}] cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
          } finally { started.delete(key); }
        }
      };
    },
  };
}
