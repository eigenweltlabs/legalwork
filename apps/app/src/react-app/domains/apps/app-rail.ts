/** An app's entry in the navigation rail's order, next to the built-in keys. */
export type AppRailKey = `app:${string}`;

export function appRailKey(id: string): AppRailKey {
  return `app:${id}`;
}

export function isAppRailKey(key: string): key is AppRailKey {
  return key.startsWith("app:") && key.length > 4;
}

export function railAppId(key: AppRailKey): string {
  return key.slice(4);
}
