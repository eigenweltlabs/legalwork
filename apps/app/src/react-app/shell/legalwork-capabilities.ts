import type { LegalworkServerCapabilities } from "../../app/lib/legalwork-server";

/** Capabilities expected by settings for a connected LegalWork workspace. */
export const ROUTE_LEGALWORK_CAPABILITIES: LegalworkServerCapabilities = {
  skills: { read: true, write: true, source: "legalwork" },
  plugins: { read: true, write: true },
  mcp: { read: true, write: true },
  commands: { read: true, write: true },
  config: { read: true, write: true },
};
