import legalworkMark from "@/assets/legalwork-mark-dark.svg";
import type { ModelRef, SuggestedPlugin } from "./types";
import { t } from "../i18n";
import { deriveMcpServerName } from "./mcp-identity";
import { githubMcpOAuth } from "@legalwork/types/connector-config";
import {
  BUILT_IN_LEGALWORK_EXTENSION_MANIFESTS,
  extensionContribution,
  extensionResource,
  isTrustedBuiltInExtension,
  type LegalWorkExtensionManifest,
} from "./extensions";

export const MODEL_PREF_KEY = "legalwork.defaultModel";
export const SESSION_MODEL_PREF_KEY = "legalwork.sessionModels";
export const THINKING_PREF_KEY = "legalwork.showThinking";
export const VARIANT_PREF_KEY = "legalwork.modelVariant";
export { LANGUAGE_PREF_KEY } from "../i18n";
export const HIDE_TITLEBAR_PREF_KEY = "legalwork.hideTitlebar";

export const SUGGESTED_PLUGINS: SuggestedPlugin[] = [];

export type ExtensionKind = "mcp" | "plugin" | "skill" | "ui-control" | "extension";

export type McpDirectoryInfo = {
  id?: string;
  /** Display name shown in the UI. */
  name: string;
  /** Safe server name for opencode.jsonc (alphanumeric, - and _ only). Auto-derived from name if omitted. */
  serverName?: string;
  description: string;
  url?: string;
  type?: "remote" | "local";
  command?: string[];
  /** A bundled connector that runs only on the local desktop server. */
  desktopCommand?: "getChromeMcpCommand";
  cwd?: string;
  environment?: Record<string, string>;
  timeout?: number;
  /** Update an existing owned connector without changing its scope or identity. */
  existingConfig?: import("@legalwork/types/connector-config").ConnectorConfig;
  configured?: import("@legalwork/types/connector-config").ConnectorDisplayItem["configured"];
  editable?: boolean;
  configEdit?: import("@legalwork/types/connector-config").ConnectorConfigEdit;
  /** Static auth headers for a remote MCP (e.g. { Authorization: "Bearer …" }).
   * When set, the server connects via these headers and skips OAuth — the way to
   * connect token-authed servers like iManage that reject the engine's OAuth redirect. */
  headers?: Record<string, string>;
  /** Omit to discover whether the server needs OAuth; false explicitly disables it. */
  oauth?: boolean;
  oauthConfig?: {
    clientId?: string;
    clientSecret?: string;
    scope?: string;
    callbackPort?: number;
    redirectUri?: string;
  };
  /** Extension category for UI grouping. Defaults to "mcp". */
  kind?: ExtensionKind;
  /** Simple Icons slug for brand icon (e.g. "notion", "stripe", "figma"). */
  iconSlug?: string;
  /** Direct icon URL (e.g. local SVG). Takes priority over iconSlug. */
  iconSrc?: string;
  /** Prompt inserted from the composer extension picker. */
  composerPrompt?: string;
  /** Whether LegalWork should show this extension as enabled before user setup. */
  defaultEnabled?: boolean;
  /** Whether LegalWork should hide this extension from the default catalog view. */
  defaultHidden?: boolean;
  /** Whether this extension is still in preview. */
  preview?: boolean;
  /**
   * First-party connector pinned to the front of the catalog and given a
   * distinct card. Reserved for Eigenwelt's own products, which a firm has
   * usually already bought before it opens this page.
   */
  featured?: boolean;
  /** Product page for a featured connector, opened from a "Learn more" link. */
  learnMoreUrl?: string;
  /**
   * Render this connector's name as its own wordmark instead of plain text.
   * Only for products with a real one; see `.lw-brand-wordmark`.
   */
  brandWordmark?: boolean;
  /**
   * A prerequisite the firm must already have before Connect can succeed, shown
   * on its own line so it survives the description clamp. Self-hosted
   * connectors need this: without it, "Connect" looks like it should just work.
   */
  setupNote?: string;
  /** Provider instructions for registering the OAuth app or obtaining connector credentials. */
  setupUrl?: string;
  /**
   * Vendor partner/program URL for connectors that are gated to named AI
   * clients and cannot be self-connected from here yet. When set, the catalog
   * shows a "Request access" link instead of an OAuth connect flow.
   */
  requestAccessUrl?: string;
  /**
   * Connector whose vendor has no OAuth dynamic client registration: the firm
   * supplies its own OAuth app clientId/secret. When set, Connect opens a setup
   * form to collect them (written into the MCP config's `oauth`). A url with
   * {placeholder} segments also triggers that form (to fill in instance/tenant).
   */
  requiresOauthClient?: boolean;
  /**
   * Connector that authenticates as a public OAuth client (PKCE): only a client
   * ID is collected, never a secret. Pairs with `requiresOauthClient` so the
   * setup form drops the secret field (e.g. RelativityOne issues a Client ID
   * but no secret).
   */
  oauthClientIdOnly?: boolean;
  /**
   * Connector whose OAuth the local engine can't complete (e.g. iManage rejects the
   * engine's http-loopback redirect URI). Connect opens a setup form that collects an
   * access token and connects via Authorization: Bearer instead of OAuth.
   */
  requiresToken?: boolean;
  /** Normalized extension manifest backing this catalog entry. */
  extensionManifest?: LegalWorkExtensionManifest;
};

function extensionManifestToDirectoryInfo(manifest: LegalWorkExtensionManifest): McpDirectoryInfo {
  const mcpResource = extensionResource(manifest, "mcp");
  return {
    id: manifest.id,
    name: manifest.name,
    serverName: mcpResource?.mcpServerName ?? manifest.id,
    // Keep this lazy: `manifest.description` is a `get` accessor backed by
    // t(), and MCP_QUICK_CONNECT is a module-scope const. Reading it here
    // would freeze the English value at import, before initLocale() runs.
    get description() {
      return manifest.description;
    },
    type: mcpResource?.command ? "local" : undefined,
    command: mcpResource?.command,
    oauth: false,
    kind: "extension",
    iconSlug: manifest.icon?.simpleIconSlug,
    iconSrc: manifest.icon?.src,
    composerPrompt: extensionContribution(manifest, "composer-prompt")?.prompt ?? manifest.composer?.prompt,
    defaultEnabled: manifest.defaultEnabled,
    defaultHidden: manifest.defaultHidden,
    preview: manifest.preview,
    extensionManifest: manifest,
  };
}

export function isBuiltInLegalWorkExtension(entry: Pick<McpDirectoryInfo, "kind" | "extensionManifest">): boolean {
  return entry.kind === "extension" && isTrustedBuiltInExtension(entry.extensionManifest);
}

/** Derive a safe MCP server name from a display name or explicit serverName. */
export function getMcpServerName(entry: Pick<McpDirectoryInfo, "name" | "serverName">): string {
  if (entry.serverName) return entry.serverName;
  return deriveMcpServerName(entry.name);
}

export const MCP_QUICK_CONNECT: McpDirectoryInfo[] = [
  {
    get name() { return t("mcp.quick_connect_legalmemory_title"); },
    serverName: "legalmemory",
    get description() { return t("mcp.quick_connect_legalmemory_desc"); },
    // First-party: LegalMemory (Knowledge Index) is Eigenwelt Labs' own
    // knowledge appliance (github.com/eigenweltlabs/LegalMemory), so every firm
    // has its own base URL — the {appliance} segment is filled in the setup
    // form. The template carries no scheme: the appliance is the firm's own
    // host, so the setup form defaults it to https but lets an internal
    // deployment state http:// explicitly, and a pasted endpoint is used as-is.
    //
    // Auth is deliberately NOT declared. The same address can be an on-prem
    // appliance behind Keycloak, the hosted demo behind Clerk, or an open
    // endpoint, and which one it is can change under us. Declaring oauth here
    // forced the sign-in flow against servers that needed none and produced an
    // auth error for a server that was answering fine. Leaving it unset lets
    // connectMcp use what the engine actually reports after probing the server,
    // which is the only thing that knows.
    url: "{appliance}/mcp/",
    type: "remote",
    kind: "mcp",
    get composerPrompt() { return t("mcp.composer_search_legalmemory") },
    // Eigenwelt's own product, and the one a firm on this page is most likely
    // to already run, so it leads the catalog rather than sitting alphabetically
    // among third-party vendors.
    featured: true,
    learnMoreUrl: "https://eigenweltlabs.com/legalmemory",
    iconSrc: "/ext-legalmemory.svg",
    get setupNote() { return t("mcp.quick_connect_legalmemory_note"); },
    brandWordmark: true,
  },
  {
    get name() { return t("mcp.quick_connect_notion_title"); },
    serverName: "notion",
    get description() { return t("mcp.quick_connect_notion_desc"); },
    url: "https://mcp.notion.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    iconSlug: "notion",
    iconSrc: "/ext-notion.svg",
  },
  {
    name: "GitHub",
    serverName: githubMcpOAuth.name,
    get description() { return t("mcp.quick_connect_github_desc"); },
    url: githubMcpOAuth.url,
    type: "remote",
    kind: "mcp",
    iconSlug: "github",
    oauth: true,
    oauthConfig: { clientId: githubMcpOAuth.clientId, scope: githubMcpOAuth.scope },
    get setupNote() { return t("mcp.quick_connect_github_note"); },
  },
  {
    name: "Google Chrome",
    serverName: "chrome",
    get description() { return t("mcp.chrome_description"); },
    type: "local",
    kind: "mcp",
    desktopCommand: "getChromeMcpCommand",
    timeout: 90000,
    get setupNote() { return t("mcp.chrome_setup"); },
    setupUrl: "https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm",
  },
  // Law-firm document, eDiscovery, contract, and legal-research connectors.
  // Endpoints verified against live vendor docs (mid-2026). Entries marked
  // `preview` need a firm admin to enable the server vendor-side and/or the
  // firm to substitute an instance/tenant segment in the URL before Connect
  // works (no dynamic client registration). See the connector catalog notes.
  {
    get name() { return t("mcp.quick_connect_imanage_title"); },
    serverName: "imanage",
    get description() { return t("mcp.quick_connect_imanage_desc"); },
    // Cloud-only, per-service path (/mcp/work; also /mcp/tracker, /mcp/insightplus).
    // iManage's OAuth requires an HTTPS redirect URI, but the local engine only offers an
    // http loopback, which iManage rejects ("redirect_uris must be absolute URLs with
    // allowed protocols") — so connect via an access token instead of OAuth.
    url: "https://cloudimanage.com/mcp/work",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "CB Insights",
    serverName: "cbinsights",
    get description() { return t("mcp.desc_cbinsights") },
    // Bearer-token protected resource (bearer_methods_supported: ["header"]). Connect
    // with an access token rather than the engine's OAuth.
    url: "https://mcp.cbinsights.com",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Courtroom5",
    serverName: "courtroom5",
    get description() { return t("mcp.desc_courtroom5") },
    // Bearer-token protected: connecting without auth fails and the server shows
    // as offline. Connect with an access token (Authorization: Bearer) rather
    // than the engine's OAuth.
    url: "https://mcp.courtroom5.com/v1",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  // --- Token-authed legal/research MCP connectors (Bearer in the Authorization header;
  // the engine's OAuth isn't used — paste an access token in the setup form). ---
  {
    name: "Lawve",
    serverName: "lawve",
    description: "AI legal research and drafting tools from Lawve.",
    url: "https://mcp.lawve.ai/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Legal Data Hunter",
    serverName: "legaldatahunter",
    get description() { return t("mcp.desc_legaldata") },
    url: "https://legaldatahunter.com/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Midpage",
    serverName: "midpage",
    get description() { return t("mcp.desc_midpage") },
    url: "https://app.midpage.ai/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Quartr",
    serverName: "quartr",
    get description() { return t("mcp.desc_quartr") },
    url: "https://mcp.quartr.com/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Solve Intelligence",
    serverName: "solveintelligence",
    get description() { return t("mcp.desc_solve") },
    url: "https://api.solveintelligence.com/mcp/",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "TechGC (TopCounsel)",
    serverName: "techgc",
    get description() { return t("mcp.desc_techgc") },
    url: "https://api.techgc.co/api/mcp/topcounsel",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Vaquill",
    serverName: "vaquill",
    get description() { return t("mcp.quick_connect_vaquill_desc") },
    // Hosted US statute server (github.com/Vaquill-AI/vaquill-mcp). One-click:
    // /mcp is OAuth 2.1 + PKCE with dynamic client registration, and accepts
    // the engine's loopback redirect. Not /s/_, the same server for API keys
    // (vq_key_…), which lists tools without auth and so never offers sign-in.
    url: "https://mcp.vaquill.ai/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
  },
  {
    name: "Verisk",
    serverName: "verisk",
    get description() { return t("mcp.desc_verisk") },
    url: "https://gatewaymcp.verisk.com/underwriting/intelligencemcp/v1",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Daloopa",
    serverName: "daloopa",
    get description() { return t("mcp.desc_daloopa") },
    url: "https://mcp.daloopa.com/server/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Dun & Bradstreet Risk Analytics",
    serverName: "dnb-risk",
    get description() { return t("mcp.desc_dnb") },
    url: "https://agents.riskanalytics.dnb.com/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Datasite",
    serverName: "datasite",
    description: "M&A and due-diligence data-room tools from Datasite.",
    url: "https://mcp.global.datasite.com/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "IBISWorld",
    serverName: "ibisworld",
    get description() { return t("mcp.desc_ibisworld") },
    url: "https://mcp.ibisworld.com",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    name: "Descrybe",
    serverName: "descrybe",
    get description() { return t("mcp.desc_descrybe") },
    // Bearer-token protected: the server returns unauthorized without an access
    // token. Connect with a token (Authorization: Bearer) rather than OAuth.
    url: "https://mcp.descrybe.com/mcp",
    type: "remote",
    oauth: false,
    requiresToken: true,
    kind: "mcp",
    preview: true,
  },
  {
    get name() { return t("mcp.quick_connect_sharepoint_title"); },
    serverName: "sharepoint",
    get description() { return t("mcp.quick_connect_sharepoint_desc"); },
    // Official ODSP/Work IQ remote server. {tenant_id} is per-firm; tenant
    // admin must consent in the M365 admin center before connecting.
    url: "https://agent365.svc.cloud.microsoft/agents/tenants/{tenant_id}/servers/mcp_SharePointRemoteServer",
    type: "remote",
    oauth: true,
    kind: "mcp",
    preview: true,
    requiresOauthClient: true,
  },
  {
    get name() { return t("mcp.quick_connect_box_title"); },
    serverName: "box",
    get description() { return t("mcp.quick_connect_box_desc"); },
    url: "https://mcp.box.com",
    type: "remote",
    oauth: true,
    kind: "mcp",
    iconSlug: "box",
    requiresOauthClient: true,
  },
  {
    get name() { return t("mcp.quick_connect_egnyte_title"); },
    serverName: "egnyte",
    get description() { return t("mcp.quick_connect_egnyte_desc"); },
    // Single managed multi-tenant endpoint; tenant resolved via OAuth. The
    // Egnyte admin must allow external LLM clients before users can connect.
    url: "https://mcp-server.egnyte.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    iconSlug: "egnyte",
    preview: true,
  },
  {
    get name() { return t("mcp.quick_connect_google_cloud_storage_title"); },
    serverName: "google-cloud-storage",
    get description() { return t("mcp.quick_connect_google_cloud_storage_desc"); },
    // Global endpoint; a project admin enables the Cloud Storage API and
    // provisions the OAuth client (8 MiB/object cap, IAM-governed).
    url: "https://storage.googleapis.com/storage/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    iconSlug: "googlecloud",
    preview: true,
    requiresOauthClient: true,
  },
  {
    get name() { return t("mcp.quick_connect_ironclad_title"); },
    serverName: "ironclad",
    get description() { return t("mcp.quick_connect_ironclad_desc"); },
    // Region-specific host (na1 = North America, eu1 = EU). Swap the region
    // and have an Ironclad admin register the OAuth app before connecting.
    url: "https://mcp.na1.ironcladapp.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    preview: true,
    requiresOauthClient: true,
    setupUrl: "https://support.ironcladapp.com/hc/en-us/articles/39887091143319-Ironclad-MCP-Server",
  },
  {
    get name() { return t("mcp.quick_connect_everlaw_title"); },
    serverName: "everlaw",
    get description() { return t("mcp.quick_connect_everlaw_desc"); },
    // Regional API host (api.everlaw.com US, api.everlaw.co.uk UK). Real path is
    // /v1/mcp (bare /mcp redirects to docs). Everlaw documents standard OAuth
    // discovery with no manual setup beyond this resource URL.
    url: "https://api.everlaw.com/v1/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    preview: true,
    setupUrl: "https://support.everlaw.com/hc/en-us/articles/49986656959771-Everlaw-MCP-Server",
  },
  {
    get name() { return t("mcp.quick_connect_highq_title"); },
    serverName: "highq",
    get description() { return t("mcp.quick_connect_highq_desc"); },
    // Instance + site templated; the HighQ Primary Owner/Owner configures the
    // MCP connector at the Enterprise level. Replace {instance} and {site}.
    url: "https://{instance}.highq.com/{site}/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    preview: true,
  },
  {
    get name() { return t("mcp.quick_connect_courtlistener_title"); },
    serverName: "courtlistener",
    get description() { return t("mcp.quick_connect_courtlistener_desc"); },
    // Free, first-party Free Law Project server. Standard OAuth with dynamic
    // client registration — genuine one-click, no firm-admin step.
    url: "https://mcp.courtlistener.com/",
    type: "remote",
    oauth: true,
    kind: "mcp",
  },
  {
    name: "Firecrawl",
    serverName: "firecrawl",
    get description() { return t("mcp.quick_connect_firecrawl_desc"); },
    // Account sign-in exposes firecrawl_gov_search; the keyless endpoint
    // offers only the general Search, Scrape and Parse tools.
    url: "https://mcp.firecrawl.dev/v2/mcp-oauth",
    type: "remote",
    oauth: true,
    kind: "mcp",
    get setupNote() { return t("mcp.quick_connect_firecrawl_note"); },
    setupUrl: "https://docs.firecrawl.dev/mcp-server",
  },
  {
    get name() { return t("mcp.quick_connect_dingduff_title"); },
    serverName: "dingduff",
    get description() { return t("mcp.quick_connect_dingduff_desc"); },
    // Attorney-built legal research server (github.com/DingDuff/dingduff-public):
    // court opinions, federal/state statutes and rules, and PACER dockets via
    // plain-English search. One-click: standard MCP OAuth — a sign-in window
    // opens on dingduff.com and returns automatically. Each user needs their
    // own DingDuff account (free while in beta; licensed attorneys per ToS).
    url: "https://app.dingduff.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
  },
  {
    name: "Patent Connector",
    serverName: "patent-connector",
    get description() { return t("mcp.quick_connect_patent_connector_desc"); },
    // Hosted endpoint published by patent.dev. OAuth discovery supports
    // PKCE and dynamic client registration, so no client credentials are needed.
    url: "https://mcp.patent.dev/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    get setupNote() { return t("mcp.quick_connect_patent_connector_note"); },
    setupUrl: "https://patent.dev/patent-connector/",
  },
  {
    get name() { return t("mcp.quick_connect_ruly_title"); },
    serverName: "ruly",
    get description() { return t("mcp.quick_connect_ruly_desc"); },
    // Jurisdiction-specific court rules, local rules, and procedural statutes.
    // One-click: OAuth 2.1 + PKCE with dynamic client registration; the desktop
    // loopback redirect is permitted on any port, so no firm-admin step. Each
    // user needs their own Ruly account with an MCP-enabled subscription (the
    // server returns 403 not_entitled until it's activated).
    url: "https://mcp.askruly.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
  },
  {
    get name() { return t("mcp.quick_connect_taxgraph_title"); },
    serverName: "taxgraph",
    get description() { return t("mcp.quick_connect_taxgraph_desc"); },
    // DE/EU-hosted German tax-law graph. One-click: OAuth with dynamic client
    // registration via Clerk. Real endpoint is the mcp. subdomain — the bare
    // tax-graph.com/mcp is the marketing site and 405s (this was err_be730ea2).
    url: "https://mcp.tax-graph.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
  },
  {
    get name() { return t("mcp.quick_connect_dropbox_title"); },
    serverName: "dropbox",
    get description() { return t("mcp.quick_connect_dropbox_desc"); },
    // Dropbox reserves dynamic registration for approved MCP clients. Other
    // clients must supply their own Dropbox app key and secret before OAuth.
    url: "https://mcp.dropbox.com/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    iconSlug: "dropbox",
    requiresOauthClient: true,
    get setupNote() { return t("mcp.quick_connect_dropbox_note"); },
    setupUrl: "https://help.dropbox.com/integrations/connect-dropbox-mcp-server",
  },
  {
    get name() { return t("mcp.quick_connect_netdocuments_title"); },
    serverName: "netdocuments",
    get description() { return t("mcp.quick_connect_netdocuments_desc"); },
    // US pod (swap us->de for EU). OAuth with dynamic client registration works;
    // the firm must be ndMAX Enterprise with MCP enabled or tools come back empty.
    url: "https://web-api.us.netdocuments.app/connect/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    preview: true,
  },
  {
    get name() { return t("mcp.quick_connect_relativity_title"); },
    serverName: "relativity",
    get description() { return t("mcp.quick_connect_relativity_desc"); },
    // RelativityOne instance MCP server. {tenantHostname} is the first segment
    // of the firm's RelativityOne URL (e.g. kcura.relativity.one → "kcura").
    // Relativity Support enables the server and issues the OAuth Client ID; it
    // is a public client (PKCE), so no client secret. The signed-in user must
    // be a RelativityOne System Administrator and acts as themselves.
    url: "https://{tenantHostname}.relativity.one/mcp",
    type: "remote",
    oauth: true,
    kind: "mcp",
    preview: true,
    requiresOauthClient: true,
    oauthClientIdOnly: true,
  },
  {
    get name() { return t("mcp.quick_connect_legalwork_ui_title"); },
    serverName: "legalwork-ui",
    get description() { return t("mcp.quick_connect_legalwork_ui_desc"); },
    type: "local",
    // Dev builds replace this with the local checkout path before writing config.
    command: ["npx", "-y", "legalwork-ui-mcp"],
    oauth: false,
    kind: "ui-control",
    iconSrc: legalworkMark,
  },
  ...BUILT_IN_LEGALWORK_EXTENSION_MANIFESTS.filter(manifest => manifest.id !== "google-workspace").map(extensionManifestToDirectoryInfo),
];

export const LEGALWORK_EXTENSION_CATALOG = MCP_QUICK_CONNECT.filter((entry) => entry.kind === "extension");
