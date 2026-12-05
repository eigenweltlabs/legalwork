/**
 * Chromium reads `--enable-features` and `--disable-features` once, and a
 * second `appendSwitch` of the same name replaces the first value. Every
 * caller that adds a feature goes through here so that the values already on
 * the command line (from the user, `ELECTRON_EXTRA_LAUNCH_ARGS` or another
 * caller) are kept.
 */

/**
 * Add features to a comma-separated feature switch, keeping what it holds.
 *
 * @param {{ commandLine: { hasSwitch(name: string): boolean; getSwitchValue(name: string): string; removeSwitch(name: string): void; appendSwitch(name: string, value?: string): void } }} app
 * @param {"enable-features" | "disable-features"} name
 * @param {string[]} features
 */
export function appendFeatures(app, name, features) {
  if (features.length === 0) return;
  const existing = app.commandLine.hasSwitch(name) ? app.commandLine.getSwitchValue(name) : "";
  if (app.commandLine.hasSwitch(name)) app.commandLine.removeSwitch(name);
  const merged = [...existing.split(","), ...features].map((feature) => feature.trim()).filter(Boolean);
  app.commandLine.appendSwitch(name, [...new Set(merged)].join(","));
}

/** @param {string} name */
export function isFeatureSwitch(name) {
  return name === "enable-features" || name === "disable-features";
}
