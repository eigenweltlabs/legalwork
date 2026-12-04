import type { AppBridgeBoot } from "@legalwork/types/apps";

/** What every frame runs before the app's own code: styles, the Tailwind source and the scripts. */
export type AppRuntime = Pick<AppBridgeBoot["boot"], "styles" | "theme" | "scripts">;

let runtime: Promise<AppRuntime> | null = null;

/** The frame's runtime, loaded with the first app that mounts and kept for the rest. */
export function loadAppRuntime(): Promise<AppRuntime> {
  runtime ??= import("virtual:legalwork-app-runtime").then((module) => module.default).catch((error: unknown) => {
    // Let the next mount try again.
    runtime = null;
    throw error;
  });
  return runtime;
}
