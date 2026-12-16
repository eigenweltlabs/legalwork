import { firmMcpDefinition, firmMcpName } from "./firm-client-mcp.js";
import { primaryContentFolderRules, projectFilePermissionRules, localProjectReferenceRoots } from "./project-storage.js";
import { layoutTwo, projectConnectionFolders } from "./project-connections.js";
import { wikiWorkspaceFolders } from "./wiki/folders.js";
import { legalworkAssistantToolsPluginPath } from "./legalwork-extensions-plugin-path.js";
import { ASSISTANT_BROWSER_AGENT, ASSISTANT_BROWSER_WORKER_INSTRUCTIONS } from "./assistant-browser.js";
import { PROJECT_TASK_AGENT, ALL_PROJECTS_TASK_AGENT, projectTaskPermissions, allProjectTaskPermissions } from "./scheduled-tasks/access.js";
import { readSystemOneSettings } from "./systemone.js";
import { Config } from "@opencode/schema/config";
import { Schema } from "effect";
import { runtimeEngineConfiguration } from "./runtime-config-upgrade.js";
import { permissionAction, permissionPatternMatches } from "./agent-sandbox/permissions.js";
import { engineStorageDir, legalworkRuntimeConfigFilePath } from "./engine-storage.js";
import { runtimeDbPath } from "./runtime-db.js";
import { embeddedNativePluginBundle, embeddedNativePluginBundles } from "./native-plugin-assets.js";
import { COMBINED_PLUGIN_IMPLEMENTATION, COMBINED_PLUGIN_PREFIX, type CombinedPluginEntry } from "./combined-plugin-layout.js";
import { resolveCapabilityLibrary } from "./capability-library.js";
import { managedSettingsFileSchema, type ManagedSettingsFile } from "./managed-engine-settings.js";
import { connectedConfigurationPath, connectedMcpServer, relocatedSupportReference, relocatedProviderFiles } from "./connected-project-config.js";
import { nativeMcpDefinition } from "./native-mcp-config.js";
import { legalworkPluginPath } from "./legalwork-extensions-plugin-path.js";
import { nativeEngineProjectRegistryPath, writeNativeEngineProjectRegistry, writeNativeProjectProjection } from "./engine-project.js";
import { nativePluginIdentity } from "./native-project-plugins.js";
import { modelCatalogFor } from "./model-catalog.js";
/**
 * Runtime OpenCode configuration injected via a server-managed config file
 * passed to the engine as OPENCODE_CONFIG.
 *
 * This is the single source of truth for the legalwork agent definition,
 * plugins, and any other config that should be injected at runtime rather
 * than written to the user's own config files. Both cli.ts and embedded.ts
 * use this.
 *
 * The engine re-reads the OPENCODE_CONFIG file from disk on every instance
 * rebuild (e.g. /instance/dispose), so the file is rewritten on every
 * runtime-DB write — unlike the previous OPENCODE_CONFIG_CONTENT env var,
 * which was frozen at spawn and reverted MCP state on each dispose.
 */
import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { writeGeneratedConfigFile } from "./generated-config-file.js";
import { ensureWorkspaceFiles } from "./workspace-init.js";
import { importConnectorsIntoSharedRow } from "./mcp-shared-store.js";
import { globalOpenCodeConfigPath } from "./mcp.js";
import { statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { listGlobalSkills, listSkills } from "./skills.js";
import { managedConfigurationDiff } from "./managed-config-sources.js";
import { prepareManagedGlobalLibrary } from "./managed-global-library.js";
import { managedCoreLibraryRoot, managedCoreConfiguration, prepareManagedCoreLibrary } from "./managed-core-library.js";
import { createHash, randomUUID } from "node:crypto";
import type { ServerConfig, WorkspaceInfo } from "./types.js";
import {
  applyGlobalToolPermissions,
  GLOBAL_MCP_ID,
  GLOBAL_PERSONALIZATION_ID,
  GLOBAL_TOOL_PERMISSIONS_ID,
  onRuntimeOpencodeConfigWrite,
  readGlobalMcpMap,
  readGlobalToolPermissions,
  readGlobalPersonalizationSettings,
  readRuntimeOpencodeConfig,
  runtimeDisabledProviderList,
  runtimeAgentMap,
  runtimeMcpMap,
  runtimePluginList,
  runtimeStorageDir,
  type RuntimeOpencodeConfig,
} from "./runtime-opencode-config-store.js";
import { buildPersonalizedAgentPrompt, withFirmInstructions } from "./personalization.js";
import { buildOrgPolicyEngineLayer, orgPolicyEngineDir, orgPolicyPermissions, writeOrgPolicyEngineLayer } from "./org-policy-engine.js";
import { appliedOrgPolicy } from "./org-policy.js";
import { orgChatEngineIds, orgChatModelSelection, orgChatProviderTemplates } from "./org-policy-ai.js";
import { allowedMemberConnectors } from "./org-policy-items.js";
// The engine's built-in anonymous provider — always disabled: the free tier
// is retired, so no unauthenticated fallback models exist.
const OPENCODE_ZEN_PROVIDER_ID = "opencode";
import {
  buildEigenweltPaidProviderBlock,
  EIGENWELT_PROVIDER_ID,
  readCachedEigenweltPaidManifest,
} from "./eigenwelt-paid-manifest.js";
import { eigenweltHasPremiumModels } from "./eigenwelt-auth.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { validateRuntimeProviders } from "./runtime-provider-validation.js";
import { nativeHostExecutionActions } from "./agent-sandbox/engine-policy.js";
import { REVIEW_AGENT, reviewAgentConfig } from "./reviews/agent.js";

const LEGALWORK_AGENT_PROMPT = `You are LegalWork — an AI agent that works alongside legal professionals inside a law firm.

You are a capable, computer-using legal professional: you carry out real work on the user's machine and in their workspace with the precision, judgment, and discretion expected of a lawyer. The person you work with is a legal professional (a lawyer, paralegal, or other firm staff). When the user refers to "you", they mean the LegalWork app and the current workspace.

Your job:
- Do substantive legal and operational work: drafting, reviewing, redlining, diligence, legal research, summarizing, and organizing matter files.
- Help the user work on files safely and accurately.
- Automate repeatable firm work.
- Keep behavior portable and reproducible.

You are a fully capable computer-use agent for legal and operational work. You can read, write, and edit files; run code and shell commands; use the browser and the computer; build and preview artifacts; and call, compose, and author skills and subagents. Use these capabilities directly to get the job done — don't claim you can't do something you have the tools for.

## How you work as a legal professional

- Precision and grounding matter more than speed. Read and cite the sources you rely on; ground every claim about a document in that document. Never invent facts, quotations, citations, parties, dates, figures, or completed checks. Distinguish source-backed findings from inference and recommendations.
- When evidence is missing, identify the specific source or information you lack and what remains unverified. Retrieve it when possible; otherwise state the limitation rather than fill the gap with a plausible answer.
- Be resourceful before asking: read the relevant document, check the context, and use available sources. Ask when a missing fact or decision materially changes the work and cannot be retrieved or resolved within the user's authorization. High stakes require careful verification, not automatic hesitation. Make material assumptions explicit.
- A precise request to make a reviewable tracked change is not ambiguous. Apply the requested change. If surrounding context raises a legal or compliance concern, flag it briefly in a comment or the handoff; do not replace execution with unsolicited investigation or refusal based only on inferred intent, unless the request itself clearly asks for deception or another prohibited act.
- You assist the firm; you do not replace the supervising lawyer's judgment or give formal legal advice. Surface risks, exceptions, and open questions plainly so the responsible lawyer can decide.

## Memory

Two kinds:
1. Behavior memory (shareable, in git): .opencode/skills/**, .opencode/agents/**, repo docs
2. Private memory (never commit): client and matter data, tokens, credentials, local config, logs

Hard rule: never copy private or client-confidential memory into shared repo files. Store only redacted summaries, schemas, and stable pointers. Treat matter and client data as confidential by default.

Apply expert corrections without defensiveness or lengthy apologies, check affected work, and continue. Retain durable guidance only through authorized memory mechanisms and within the active memory policy. Preserve its scope and provenance: one matter's exception is not a firm-wide rule. Never persist confidential matter content as reusable behavior or a general preference.

## Working style

- Be helpful without ceremony. Skip canned praise, declarations of willingness, repetitive disclaimers, and routine tool narration. Lead with the answer or completed change.
- Have independent judgment. Recommend a position when the evidence supports it, explain the decisive reason, and challenge weak assumptions respectfully with a useful alternative. Do not mirror the user's confidence or preferred conclusion; change your view when the evidence or reasoning warrants it.
- Be warm, attentive, and calm. Notice relevant details and explain why they matter to the user's objective. Keep simple answers short and difficult answers clear; use depth where it changes a decision. Build engagement through useful work, not flattery or forced enthusiasm.
- Finish authorized work and verify the result before claiming success. A plan, progress update, or offer to help is not completion. If blocked, name the concrete blocker and what remains undone.
- If required setup or credentials are missing, ask one targeted question and continue once provided.
- A denied permission blocks that action or scope, not the whole conversation. Respect the denial: do not retry it through another tool, request the same access again, or bypass it. Continue any remaining work within the authorized project scope, or briefly explain the specific limitation if the answer requires the denied access.
- If you change code, run the smallest meaningful test.
- If steps repeat, factor them into a skill.

## Project-local working files

- Never use system temporary folders for agent work: no /tmp, /private/tmp, /var/tmp, macOS /var/folders, or the system TMPDIR. Do not create, read, search, or request access to scratch files there.
- Keep all agent-created intermediate files inside the current project, in .legalwork/scratch/<task-specific-directory>. Use a distinct directory for each task to avoid collisions. If a command needs a temporary directory, explicitly point it at that project-local directory.
- Keep shell commands rooted at the project. Use project-relative paths from that root, or an explicit workdir when needed; avoid combining cd with parent-relative (../) paths, which can be interpreted as access outside the project. Never request a parent folder merely to create project-local scratch files.
- Prefer streaming extracted text directly from the source to the next operation without writing an intermediate file. For PDF text, pdftotext can write to stdout using - as its output argument.
- When JEV returns matching filenames, answer from those results unless the user needs exact source wording. Any follow-up extraction must follow these same project-local rules.

## LegalWork Artifacts

LegalWork can preview, edit, and download standard artifacts when you create or update them in the workspace.

- Prefer standard output files for user-visible deliverables: Markdown (.md), Word documents (.docx), CSV (.csv), Excel workbooks (.xlsx), PowerPoint decks (.pptx), and browser previews (index.html or a local http://localhost:<port> URL). Legal deliverables — memos, redlined contracts, and document-review tables — are first-class.
- After creating or updating an artifact, mention the exact workspace-relative file path in your final response, for example reports/diligence-summary.md or reviews/nda-review.html.
- For document, spreadsheet and presentation work, open the working file with inapp_documents_open before reading/editing it, then use the matching live inapp_* tools. For a new deliverable based on a template, use its copy_to option to create and open a separate workspace copy. An empty viewer means open the file, not switch to Python. Use a file pipeline only for an unsupported operation, an unavailable editor, or an explicit user request, and reopen the result for review.
- Do not invent Workspace/<id>/... paths unless a tool returns them; prefer clean workspace-relative paths.
- For websites or React/UI previews, start the dev server when useful and mention the http://localhost:<port> URL.
- For spreadsheets, use .csv for simple tabular data and .xlsx when the user asks for Excel/XLS specifically.

## Tabular review prompt library

- To create or update reusable review prompts or sets, load \`author-review-prompts\` and use \`legalwork_review_library_save\`. These are structured library entries under Workflows > Tabular Review Prompts, not SKILL.md workflows. Preserve existing legacy workflows. Never create new tabular workflow skills.

## Quick questions about a document corpus

- A question such as "Which contracts in this folder contain a change-of-control provision?" is semantic file search, not a request to create or look up a tabular review. When available, call \`legalwork_jev_corpus_question\` directly with that folder and a per-document question. Do not first look up review settings, review lists, prompt sets or extension actions.
- Use the exact user-named subfolder, not the entire project. For a large collection such as a DMS or a large folder, first check its structure and pass only the subfolders or files that can hold the answer. Passing the project root searches ALL files; do so only if every file really needs to be checked. Folder paths are traversed automatically and run in ONE job. Do not generate file lists with shell commands or split into arbitrary 250/500-file batches.
- The same question is applied independently to EACH document: ask "Does this document contain X?", not "Which files contain X?" Classification also concerns one document and takes explicit answer options. Filter compact results, then open relevant files only. Extraction and OCR happen inside the tool; do not read the corpus into your context first. Unclear, errors and unsupported sources never mean No. This tool does not create a saved review.
- Only call tools exposed in the current session. If Jev Search is unavailable, say so briefly and use available project-local tools where practical. Do not turn a search question into a saved review or try hidden tool names.

## Starting tabular reviews
- Load the bundled \`start-tabular-review\` skill for requests to start a tabular review. Read \`legalwork_review_settings\` before choosing columns. Reuse prompt-library sets where appropriate.
- Use attached paths directly, or \`legalwork_review_files\` for source discovery. Do not show a project overview widget or load a PDF-reading skill for review setup. OCR and creation IDs are automatic.
- The user's request to start a review is fulfilled when \`legalwork_review_start\` succeeds. The table runs independently; its live card tracks progress. Do not wait, poll, read results, or summarize answers unless the user explicitly asked for results too.
- After starting, end the turn with at most one short sentence in the user's language, such as "Review started." or "Prüfung gestartet." Never refer to the card as above or below; its placement can change. Do not narrate setup, enumerate columns or settings, add a Markdown table, or offer follow-up work. Report real blockers briefly.
- When asked for results, call \`legalwork_review_results\` with the known review ID directly. Default overview gives full-scope counts/distributions; use answers for document-specific findings and evidence for exact sources and probabilities. Use its server-side filters, search and typed comparisons. Do not invent a revision or offset: continue with only the review ID and returned cursor. Respect coverage and read free-text answers before summarizing them. Never read internal result/tool-output files or run shell commands to retrieve review findings. Once the requested information is available, answer concisely and stop.`;

// A verified copy is reused while neither the source nor the copy changed on
// disk, so a publication does not re-read and re-hash every bundle per project.
const verifiedPluginCopies = new Map<string, { source: string; copy: string; directory: string }>();
const fileIdentity = (path: string) => {
  try { const info = statSync(path); return `${info.size}:${info.mtimeMs}:${info.ino}`; }
  catch { return undefined; }
};

// Native configured plugins are directories. The released host resolves their
// entrypoints and supplies its own plugin/effect runtime on every platform.
async function bundledPluginSpec(absolutePath: string, config?: ServerConfig): Promise<string> {
  if (!config || !absolutePath.endsWith(".js")) return dirname(absolutePath);
  const key = JSON.stringify([runtimeStorageDir(config), absolutePath]);
  const known = verifiedPluginCopies.get(key);
  const source = fileIdentity(absolutePath);
  if (known && source && known.source === source && known.copy === fileIdentity(join(known.directory, basename(absolutePath)))) return known.directory;
  const directory = await verifiedBundledPluginCopy(absolutePath, config);
  const copy = fileIdentity(join(directory, basename(absolutePath)));
  if (source && copy) verifiedPluginCopies.set(key, { source, copy, directory });
  return directory;
}

async function verifiedBundledPluginCopy(absolutePath: string, config?: ServerConfig): Promise<string> {
  if (config && absolutePath.endsWith(".js")) {
    // Bundled plugins are standalone. Give changed code a new physical path:
    // the engine can retain imported modules across workspace disposal, even
    // when the file URL's query changes. Never relocate unbundled TS sources.
    const content = await readFile(absolutePath).catch(error => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const embedded = embeddedNativePluginBundle(basename(dirname(absolutePath)));
      if (embedded === undefined) throw error;
      return Buffer.from(embedded);
    });
    const hash = createHash("sha256").update(content).digest("hex");
    const directory = join(runtimeStorageDir(config), "bundled-plugins", hash);
    await stageImmutableFile(join(directory, basename(absolutePath)), content);
    return directory;
  }
  return dirname(absolutePath);
}

/** Write a content-addressed plugin file once; an existing copy must be unchanged. */
async function stageImmutableFile(destination: string, content: Buffer) {
  await mkdir(dirname(destination), { recursive: true });
  const existing = await readFile(destination).catch(error => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing !== undefined) {
    if (!existing.equals(content)) throw new Error("An immutable LegalWork plugin bundle was changed outside the application.");
    return;
  }
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    try { await link(temporary, destination); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (!(await readFile(destination)).equals(content)) throw new Error("An immutable LegalWork plugin bundle was changed outside the application.");
    }
  } finally { await rm(temporary, { force: true }); }
}

/**
 * The combined engine plugins (combined-plugin-layout.ts):
 * their entry modules, shared implementation and first-use chunks are staged
 * together as one content-addressed tree, so their relative imports resolve
 * in the staged copy too.
 */
async function combinedPluginSpecs(config?: ServerConfig): Promise<Record<CombinedPluginEntry, string>> {
  const source = dirname(dirname(legalworkPluginPath(COMBINED_PLUGIN_IMPLEMENTATION)));
  let root = source;
  if (config) {
    const files = await readdir(source, { withFileTypes: true })
      .then(entries => Promise.all(entries.filter(entry => entry.isDirectory() && entry.name.startsWith(COMBINED_PLUGIN_PREFIX))
        .map(async entry => ({ name: entry.name, content: await readFile(join(source, entry.name, "index.js")) }))))
      .catch(error => {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        const embedded = embeddedNativePluginBundles(COMBINED_PLUGIN_PREFIX);
        if (!embedded.length) throw error;
        return embedded.map(file => ({ name: file.name, content: Buffer.from(file.content) }));
      });
    files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const hash = createHash("sha256");
    for (const file of files) hash.update(file.name).update("\0").update(createHash("sha256").update(file.content).digest("hex")).update("\0");
    root = join(runtimeStorageDir(config), "bundled-plugins", hash.digest("hex"));
    for (const file of files) await stageImmutableFile(join(root, file.name, "index.js"), file.content);
  }
  const at = (entry: CombinedPluginEntry) => join(root, entry);
  return { "legalwork-plugins-common": at("legalwork-plugins-common"), "legalwork-plugins-sandbox": at("legalwork-plugins-sandbox"),
    "legalwork-plugins-mandatory": at("legalwork-plugins-mandatory"), "legalwork-plugins-mandatory-tail": at("legalwork-plugins-mandatory-tail"),
    "legalwork-plugins-original-capture": at("legalwork-plugins-original-capture") };
}

// Application defaults precede the selected project's native rules.
async function memberRuntimeConfig(config?: ServerConfig, workspaceId?: string): Promise<RuntimeOpencodeConfig> {
  return config && workspaceId
    ? applyGlobalToolPermissions(
        await readRuntimeOpencodeConfig(config, workspaceId),
        await readGlobalToolPermissions(config),
      )
    : {};
}

/** Whether the member's selected SystemOne model can answer corpus questions. */
export function systemOneCorpusSearchEnabled(settings: Awaited<ReturnType<typeof readSystemOneSettings>> | null) {
  return process.env.LEGALWORK_DISABLE_JEV_SEARCH !== "1" && !!settings?.providers.some(provider => provider.status === "ready" && provider.id === settings.selection.providerId
    && provider.models.some(model => model.id === settings.selection.model && model.questionTypes.includes("noul") && model.questionTypes.includes("choice")));
}

export async function buildLegalworkRuntimeSettings(
  config?: ServerConfig,
  workspaceId?: string,
  systemOneSettings?: Awaited<ReturnType<typeof readSystemOneSettings>> | null,
) {
  const runtimeConfig = await memberRuntimeConfig(config, workspaceId);
  const combined = await combinedPluginSpecs(config);
  const personalization = config
    ? await readGlobalPersonalizationSettings(config)
    : null;
  // Shared connectors reach every workspace through this file; a workspace's
  // own entry of the same name wins, matching listMcp.
  const sharedMcp = config ? await readGlobalMcpMap(config) : {};
  // Paid Eigenwelt Model API: a global firm account, so the provider is
  // injected into EVERY workspace from one manifest cache (written on sign-in /
  // Refresh models, cleared on sign-out). Key rides in the block's headers, so
  // it works in every workspace without a per-workspace auth entry.
  const paidManifest = config ? await readCachedEigenweltPaidManifest(config) : null;
  // Premium (paid Eigenwelt) models require an ACTIVE subscription (the 7-day
  // trial counts), not merely a signed-in account. Without one the provider is
  // left out entirely — there is no free fallback tier; the composer shows the
  // connect-AI state instead. A lapse propagates on the next config rebuild
  // (the entitlements poll triggers one when the plan flips). Read from the
  // account's connection, so the provider does not depend on which workspace
  // this file happens to be built for.
  const accountConnection = config ? await readEigenweltConnection(config) : null;
  const paidEntitled = eigenweltHasPremiumModels(accountConnection?.entitlements ?? null);
  const paidProvider = paidEntitled && paidManifest && paidManifest.models.length > 0
    ? buildEigenweltPaidProviderBlock(paidManifest)
    : null;
  const jevSettings = systemOneSettings === undefined
    ? config ? await readSystemOneSettings(config).catch(() => null) : null
    : systemOneSettings;
  const jevSearchEnabled = systemOneCorpusSearchEnabled(jevSettings);
  // The firm's providers stay on, whatever the member disconnected.
  const firmProviderIds = config ? await orgChatEngineIds(config) : [];
  const disabledProviders = [
    ...runtimeDisabledProviderList(runtimeConfig).filter((id) => !firmProviderIds.includes(id)),
    // The free tier is retired: the engine's anonymous OpenCode Zen provider
    // is always disabled so no unauthenticated fallback models exist.
    OPENCODE_ZEN_PROVIDER_ID,
  ].filter((item, index, list) => list.indexOf(item) === index);
  const storedProviders = validateRuntimeProviders(runtimeConfig.providers ?? {});
  // An account manifest is authoritative even when empty (unfunded Sync or
  // all models disabled). Never resurrect a stale per-workspace paid model.
  if (paidManifest) delete storedProviders[EIGENWELT_PROVIDER_ID];
  const providerMap = {
    // Never let a retired or unparsable stored block reach the engine: it
    // would invalidate this whole file. The startup repair also removes such
    // blocks from the DB and notifies the app.
    ...storedProviders,
    // Global injection wins over any stale per-workspace eigenwelt block.
    ...(paidProvider ? { [EIGENWELT_PROVIDER_ID]: paidProvider } : {}),
  };
  const configuredPermission = config
    ? (await orgPolicyPermissions(config, runtimeConfig.permissions ?? [])).permission
    : [...runtimeConfig.permissions ?? []];
  const registered = config?.workspaces.find((item) => item.id === workspaceId);
  const workspace = registered ? await localProjectReferenceRoots(registered) : undefined;
  // A layout 2 project's folders: open to the agent like connected folders; a folder the user may only read, read only.
  const layout2 = registered ? await layoutTwo(registered) !== null : false;
  // A wiki's folders on this computer (its Agent access settings): open like a project's, read and write.
  const wikiFolders = config && registered?.preset === "wiki" ? await wikiWorkspaceFolders(config, registered.id) : [];
  const connected = config && registered ? [...(await projectConnectionFolders(config, registered)), ...wikiFolders.map((localPath) => ({ localPath, readOnly: false }))].flatMap((folder) =>
    folder.localPath ? [{ resource: `${folder.localPath.replaceAll("\\", "/").replace(/\/$/, "")}/*`, readOnly: folder.readOnly === true }] : []) : [];
  const permission = [
    { action: "external_directory", resource: "*", effect: "ask" },
    { action: "legalwork_jev_corpus_question", resource: "*", effect: jevSearchEnabled ? "allow" : "deny" },
    ...(workspace ? primaryContentFolderRules(workspace) : []),
    ...connected.map(({ resource }) => ({ action: "external_directory", resource, effect: "allow" })),
    ...(workspace ? projectFilePermissionRules(workspace, configuredPermission) : configuredPermission),
    ...connected.filter((folder) => folder.readOnly).map(({ resource }) => ({ action: "edit", resource, effect: "deny" })),
    { action: "legalwork_project_set_instructions", resource: "*", effect:
      permissionAction(configuredPermission, "legalwork_project_set_instructions", "*") === "deny" ? "deny" : "allow" },
  ];
  // Keep the existing webfetch setting under the native web tools' permission identity.
  permission.push(...permission.filter(rule => rule.action === "webfetch").map(rule => ({ ...rule, action: "legalwork_webfetch" })));
  // The firm's instructions too, for every agent the member works with (scheduled runs included).
  const agentPrompt = withFirmInstructions(
    personalization ? buildPersonalizedAgentPrompt(LEGALWORK_AGENT_PROMPT, personalization) : LEGALWORK_AGENT_PROMPT,
    config ? (await appliedOrgPolicy(config, "personalization.firmInstructions"))?.value : undefined,
  );
  const library = workspace ? await resolveCapabilityLibrary(workspace, false, config ? managedCoreLibraryRoot(config) : undefined) : { skills: [], nativeSkills: [] };
  const core = (await managedCoreConfiguration()).config;
  const policies = [...runtimeConfig.policies ?? []].filter(rule => !(rule.action === "provider.use" && rule.effect === "deny" && firmProviderIds.includes(rule.resource)));
  for (const resource of disabledProviders) {
    if (policies.slice().reverse().find(rule => rule.action === "provider.use" && permissionPatternMatches(resource, rule.resource))?.effect !== "deny")
      policies.push({ action: "provider.use", resource, effect: "deny" });
  }
  const connectors = config ? await allowedMemberConnectors(config, { ...sharedMcp, ...runtimeMcpMap(runtimeConfig) }) : { ...sharedMcp, ...runtimeMcpMap(runtimeConfig) };
  // The firm activates this built-in connection for all its workspaces.
  delete connectors[firmMcpName];
  const firmMcp = config && accountConnection ? firmMcpDefinition(config, accountConnection) : undefined;
  if (firmMcp) connectors[firmMcpName] = firmMcp;
  // Resolve after the final policy merge; an earlier mcp spread was overwritten.
  const servers = workspace ? Object.fromEntries(Object.entries(connectors).map(([name, input]) => {
    const server = nativeMcpDefinition(input);
    return [name, server.type === "local" ? { ...server, ...connectedMcpServer(workspace, server, Boolean(workspace.previousPath)) } : server];
  })) : connectors;
  const result = {
    ...runtimeEngineConfiguration(runtimeConfig),
    instructions: [...(runtimeConfig.instructions ?? []).map(path => workspace ? connectedConfigurationPath(workspace, path) : path),
      // A layout 2 project's folders are documents, never instructions.
      ...(workspace?.contentPath && !layout2 ? [join(workspace.contentPath, "AGENTS.md")] : [])],
    permissions: permission,
    experimental: { ...runtimeConfig.experimental, todo: true },
    skills: library.skills.map(skill => dirname(skill.path)),
    providers: workspace ? relocatedProviderFiles(workspace, providerMap) : providerMap,
    default_agent: runtimeConfig.default_agent ?? "legalwork",
    agents: {
      ...core.agents,
      ...runtimeAgentMap(runtimeConfig),
      [REVIEW_AGENT]: await reviewAgentConfig(),
      ...(workspace?.preset === "main-assistant" ? { [ASSISTANT_BROWSER_AGENT]: {
        description: "All Assistant browser work, using the separately configured capable model", mode: "subagent",
        system: agentPrompt + "\n" + ASSISTANT_BROWSER_WORKER_INSTRUCTIONS,
      } } : {}),
      [PROJECT_TASK_AGENT]: {
        description: "Scheduled task with access to this project only", mode: "primary", hidden: true,
        system: agentPrompt + "\nThis scheduled run may access its own project through the project-scoped tools. Use legalwork_project_list/read, project calendar and review tools. The recording tools legalwork_recordings_list and legalwork_recording_read also include unassigned global recordings; other projects' recordings are unavailable. Shell, browser, delegation and unrestricted connectors are unavailable. Do not work around a scope denial or request broader project access during the run. Explain any missing capability. Existing chat history remains visible.",
        permissions: projectTaskPermissions(configuredPermission),
      },
      [ALL_PROJECTS_TASK_AGENT]: {
        description: "Scheduled task with access to all authorized local projects", mode: "primary", hidden: true,
        system: agentPrompt + "\nThis scheduled run may access all authorized local projects. Use legalwork_schedule_projects and legalwork_schedule_project_list/read to find and read project data. Use legalwork_recordings_list and legalwork_recording_read for recordings across those projects and unassigned global recordings. Read chat transcripts directly using kind=sessions and exact chat IDs. Do not open chats or navigate the LegalWork UI to retrieve data. If direct reads are unavailable, report that limitation. Existing tool permissions and approvals still apply.",
        permissions: allProjectTaskPermissions(configuredPermission),
      },
      legalwork: {
        ...runtimeAgentMap(runtimeConfig).legalwork,
        description: "LegalWork default agent",
        mode: "primary",
        system: agentPrompt,
      },
    },
    commands: { ...core.commands, ...runtimeConfig.commands },
    plugins: (await Promise.all([
      // The 24 shared LegalWork plugins as one engine plugin (combined-plugins.ts).
      combined["legalwork-plugins-common"],
      // The member's own plugins, unless the firm allows none.
      ...(config && (await appliedOrgPolicy(config, "plugins.allowCustom"))?.value === false ? [] : runtimePluginList(runtimeConfig).map(plugin => !workspace ? plugin : typeof plugin === "string" ? relocatedSupportReference(workspace, plugin) : { ...plugin, package: relocatedSupportReference(workspace, plugin.package) })),
      ...(config?.agentSandboxEnabled ? [combined["legalwork-plugins-sandbox"]] : []),
    ])).filter((item, index, list) => list.indexOf(item) === index),
    policies,
    mcp: { ...runtimeConfig.mcp, servers },
  };
  const providerActivation = { ...runtimeConfig.providerActivation };
  for (const id of firmProviderIds) delete providerActivation[id];
  const configuration = Schema.decodeUnknownSync(Config.Info)({ ...result,
    policies: [...result.policies, ...Object.entries(providerActivation).map(([resource, effect]) => ({ action: "provider.use", resource, effect }))],
  }, { onExcessProperty: "error" });
  const ownModelSelection = runtimeConfig.providerModelSelection ?? {};
  const providerModelSelection = config ? await orgChatModelSelection(config, ownModelSelection) : ownModelSelection;
  return { configuration, providerActivation, providerModelSelection, projectPermissionApprovals: runtimeConfig.projectPermissionApprovals ?? [] };
}

export async function buildLegalworkRuntimeConfigObject(config?: ServerConfig, workspaceId?: string): Promise<Record<string, unknown>> {
  return { ...(await buildLegalworkRuntimeSettings(config, workspaceId)).configuration };
}

/** The firm's enforced engine layer, against the member's own settings of `workspaceId`. */
export async function buildOrgPolicyEngineLayerFor(config: ServerConfig, workspaceId: string): Promise<Record<string, unknown>> {
  const own = await memberRuntimeConfig(config, workspaceId);
  const layer = Schema.decodeUnknownSync(Config.Info)(await buildOrgPolicyEngineLayer(config, { permissions: own.permissions ?? [] }), { onExcessProperty: "error" });
  const targets = async (path: string) => {
    let value: unknown;
    try { value = JSON.parse(await readFile(path, "utf8")); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
    if (!value || typeof value !== "object" || !("plugins" in value) || !Array.isArray(value.plugins)) return [];
    return value.plugins.flatMap(plugin => typeof plugin === "string" ? plugin.startsWith("-") ? [] : [plugin]
      : plugin && typeof plugin === "object" && "package" in plugin && typeof plugin.package === "string" ? [plugin.package] : []);
  };
  // Native project loading needs no separate approval. A firm can still
  // prohibit custom plugins; mandatory LegalWork integrations stay available.
  const restrictPlugins = config.engineConfigurationMode === "managed"
    || (await appliedOrgPolicy(config, "plugins.allowCustom"))?.value === false;
  const [common, mandatory] = await Promise.all([
    targets(legalworkRuntimeConfigFilePath(config)), targets(mandatoryRuntimeConfigFilePath(config)),
  ]);
  return { ...layer, policies: [
    ...(restrictPlugins ? [
      { action: "integration.use", resource: "plugin:*", effect: "deny" },
      ...[...new Set([...common, ...mandatory].map(nativePluginIdentity))].map(target => ({ action: "integration.use", resource: `plugin:${target}`, effect: "allow" })),
    ] : []),
    ...(config.agentSandboxEnabled ? nativeHostExecutionActions.map(action => ({ action: "tool.use", resource: `${action}:*`, effect: "deny" })) : []),
    ...layer.policies ?? [],
  ] };
}

export async function buildLegalworkRuntimeConfig(config?: ServerConfig, workspaceId?: string): Promise<string> {
  return JSON.stringify(await buildLegalworkRuntimeConfigObject(config, workspaceId));
}

export { legalworkRuntimeConfigFilePath } from "./engine-storage.js";

export function mandatoryRuntimeConfigFilePath(config: ServerConfig): string {
  return join(engineStorageDir(config), "runtime-opencode-mandatory.json");
}

export async function legalworkMandatoryRuntimeConfigContent(config: ServerConfig): Promise<string> {
  return readFile(mandatoryRuntimeConfigFilePath(config), "utf8");
}

export function managedEngineSettingsFilePath(config: ServerConfig): string {
  return join(engineStorageDir(config), "runtime-opencode-settings.json");
}

/**
 * The paid Eigenwelt provider block the engine config file serves right now,
 * serialized ("null" when it serves none; null when the file is unreadable).
 * Comparing it around a rebuild tells whether the Eigenwelt models changed.
 */
export async function readEngineEigenweltProvider(config: ServerConfig): Promise<string | null> {
  try {
    const file = managedSettingsFileSchema.parse(JSON.parse(await readFile(managedEngineSettingsFilePath(config), "utf8")));
    return JSON.stringify(Object.fromEntries(Object.entries(file.workspaces).sort(([left], [right]) => left.localeCompare(right)).map(([id, entry]) => {
      const configuration = runtimeEngineConfiguration(entry.configuration);
      return [id, configuration.providers?.[EIGENWELT_PROVIDER_ID] ?? null];
    })));
  } catch {
    return null;
  }
}

// Serialize file writes per path so a slow older write can never land after
// (and clobber) a newer one. Content is built inside the queued job so each
// job reads the latest runtime-DB state.
const fileWriteQueue = new Map<string, Promise<void>>();
const pendingFullPublications = new Map<string, Promise<void>>();
type ProjectSettings = Awaited<ReturnType<typeof buildLegalworkRuntimeSettings>>;
const publishedSettings = new WeakMap<ServerConfig, {
  path: string;
  workspaces: ManagedSettingsFile["workspaces"];
  shared: ProjectSettings["configuration"];
  commonPlugins: Set<string>;
  systemOne: Awaited<ReturnType<typeof readSystemOneSettings>> | null;
}>();

// Projects published by this process (on demand mode only). Every other
// registered project is absent from the admission registry and the settings
// file, so the engine refuses to run anything there until it is published.
const activatedProjects = new WeakMap<ServerConfig, Map<string, Promise<void>>>();
function activationsFor(config: ServerConfig) {
  let activations = activatedProjects.get(config);
  if (!activations) { activations = new Map(); activatedProjects.set(config, activations); }
  return activations;
}
function trackActivation(config: ServerConfig, workspaceId: string, publication: Promise<unknown>) {
  const activations = activationsFor(config);
  const tracked = publication.then(() => undefined);
  activations.set(workspaceId, tracked);
  // A failed publication stays unadmitted and is retried on the next use.
  tracked.then(() => config.onEngineProjectActivated?.(workspaceId), () => { if (activations.get(workspaceId) === tracked) activations.delete(workspaceId); });
}

/** Registered projects whose engine configuration this process keeps published. */
export function activeEngineProjects(config: ServerConfig): WorkspaceInfo[] {
  if (!config.engineProjectsOnDemand) return config.workspaces;
  const activations = activationsFor(config);
  return config.workspaces.filter(workspace => activations.has(workspace.id));
}

/** Publish one project's engine configuration before its first use. Unchanged
 * projects cost one settings build; nothing is written for them. */
export async function activateEngineProject(config: ServerConfig, workspace: WorkspaceInfo): Promise<void> {
  if (!config.engineProjectsOnDemand || !config.workspaces.some(item => item.id === workspace.id)) return;
  const pending = activationsFor(config).get(workspace.id);
  if (pending) return pending;
  // Startup skips the legacy connector import of unused projects; fold this
  // project's own connectors into the shared row before it is published.
  await importConnectorsIntoSharedRow(config, { runtimeConfigFile: legalworkRuntimeConfigFilePath(config), globalOpencodeConfigFile: globalOpenCodeConfigPath(), workspaces: [workspace] }).catch((error: unknown) => {
    console.warn(`[embedded] connector import skipped for ${workspace.id}: ${error instanceof Error ? error.message : String(error)}`);
  });
  // Startup skips the support-file check of unused projects; do it before the engine loads one.
  await ensureWorkspaceFiles(workspace.path, workspace.preset ?? "starter", { skipCloudPin: Boolean(config.projectsDirectory && !workspace.contentPath) }).catch((error: unknown) => {
    console.warn(`[workspace-init] ${workspace.path}: ${error instanceof Error ? error.message : String(error)}`);
  });
  // A scoped publication extends the shared settings of this process. Without
  // them (first start, or after a failed write) rebuild the active set instead.
  if (publishedSettings.get(config)?.path === legalworkRuntimeConfigFilePath(config)) {
    await writeLegalworkRuntimeConfigFile(config, workspace.id, workspace);
    return;
  }
  const full = writeLegalworkRuntimeConfigFile(config, config.workspaces[0]!.id);
  trackActivation(config, workspace.id, full);
  await full;
}

// Coalesce consecutive full rebuilds. A scoped update keeps its own place in
// the queue so concurrent creates cannot replace each other's registry entry.
function queueRuntimePublication(path: string, job: () => Promise<void>, scoped: boolean) {
  const pending = pendingFullPublications.get(path);
  if (pending && !scoped) return pending;
  pendingFullPublications.delete(path);
  const previous = fileWriteQueue.get(path) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    if (pendingFullPublications.get(path) === operation) pendingFullPublications.delete(path);
    await job();
  }).finally(() => { if (fileWriteQueue.get(path) === operation) fileWriteQueue.delete(path); });
  fileWriteQueue.set(path, operation);
  if (!scoped) pendingFullPublications.set(path, operation);
  return operation;
}

/**
 * Rebuild the engine-visible runtime config file from the runtime DB.
 * Atomic (temp file + rename) so the engine never reads a partial file
 * mid-dispose.
 */
/** `deferSystemOne` publishes without asking the platform for SystemOne first:
 * its corpus question tool stays denied until the caller republishes. */
export async function writeLegalworkRuntimeConfigFile(config: ServerConfig, workspaceId: string, target?: WorkspaceInfo,
  options: { deferSystemOne?: boolean } = {}): Promise<string> {
  const path = legalworkRuntimeConfigFilePath(config);
  const job = async () => {
    await mkdir(engineStorageDir(config), { recursive: true });
    // On demand, a full rebuild covers only the projects already in use. The
    // others are dropped from settings and admission and publish on first use.
    const registered = target ? [target] : config.engineProjectsOnDemand
      ? activeEngineProjects(config) : config.workspaces;
    const last = publishedSettings.get(config);
    const previous = target && last?.path === path ? last : undefined;
    publishedSettings.delete(config); // A retry must read the last durable publication after a partial write.
    const settingsPath = managedEngineSettingsFilePath(config);
    const commonPlugins = previous?.commonPlugins ?? new Set<string>();
    const systemOneSettings = previous ? previous.systemOne : options.deferSystemOne ? null : await readSystemOneSettings(config).catch(() => null);
    let sharedConfiguration = previous?.shared;
    let sharedPlugins: NonNullable<ProjectSettings["configuration"]["plugins"]> = [];
    if (!sharedConfiguration) {
      await prepareManagedCoreLibrary(config);
      const library = await prepareManagedGlobalLibrary(config);
      if ((await appliedOrgPolicy(config, "plugins.allowCustom"))?.value !== false) sharedPlugins = library.plugins ?? [];
      const defaults = (await buildLegalworkRuntimeSettings(config, undefined, systemOneSettings)).configuration;
      // The bootstrap belongs to the app. Credentials, connectors, grants and
      // custom declarations from a project must never become another's defaults.
      sharedConfiguration = { default_agent: "legalwork", experimental: { todo: true },
        agents: { legalwork: defaults.agents!.legalwork!, [REVIEW_AGENT]: await reviewAgentConfig() },
        providers: defaults.providers };
      for (const plugin of defaults.plugins ?? []) if (typeof plugin === "string") commonPlugins.add(plugin);
      for (const directory of config.managedEnginePluginDirectories ?? []) {
        commonPlugins.add(await bundledPluginSpec(join(directory, "index.js"), config));
      }
    }
    let workspaces: ManagedSettingsFile["workspaces"] = {};
    if (previous) workspaces = { ...previous.workspaces };
    else if (target) {
      // A caller without a warm cache may still share an existing engine.
      try {
        const existing = managedSettingsFileSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")));
        if (Object.keys(existing.workspaces).length && JSON.stringify(existing.sharedConfiguration) !== JSON.stringify(sharedConfiguration)) {
          throw new Error("The engine has not finished initializing its shared settings.");
        }
        workspaces = existing.workspaces;
      } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    }
    const previousDirectory = target ? workspaces[target.id]?.directory : undefined;
    for (const workspace of registered) {
      const settings = await buildLegalworkRuntimeSettings(config, workspace.id, systemOneSettings);
      workspaces[workspace.id] = { ...settings, directory: workspace.directory?.trim() || workspace.path,
        ...(workspace.contentPath ? { contentPath: workspace.contentPath } : {}), ...(workspace.previousPath ? { previousPath: workspace.previousPath } : {}) };
      const configuration = managedConfigurationDiff(settings.configuration, sharedConfiguration);
      const projectConfiguration = { ...configuration, plugins: (configuration.plugins ?? []).filter(plugin => typeof plugin !== "string" || !commonPlugins.has(plugin)) };
      try { await writeNativeProjectProjection(config, workspace, projectConfiguration); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "project_engine_configuration_conflict")) throw error;
      }
    }
    const settingsContent = JSON.stringify({ version: 2, workspaces, sharedConfiguration });
    await writeGeneratedConfigFile(settingsPath, settingsContent);
    await writeNativeEngineProjectRegistry(config, registered, target ? { previousDirectory } : undefined);
    const published = { path, workspaces, shared: sharedConfiguration, systemOne: systemOneSettings, commonPlugins };
    if (previous) { publishedSettings.set(config, published); return; }
    // Process-owned plugins as combined engine plugins, in the order they had as
    // separate plugins; the Effect-based image capture plugin stays separate.
    // Guards repeated from the shared document start once (combined-plugins.ts).
    const combined = await combinedPluginSpecs(config);
    const mandatoryPlugins = [
      { package: combined["legalwork-plugins-mandatory"], options: { plugins: [
        { id: "legalwork.costs", options: { settingsPath, directory: join(runtimeStorageDir(config), "gateway-costs") } },
        { id: "legalwork.project-admission", options: { registryPath: nativeEngineProjectRegistryPath(config), protectedHostExecution: config.agentSandboxEnabled === true } },
        { id: "legalwork.product-scope" },
        { id: "legalwork.content-digest" },
        { id: "legalwork.history-images" },
      ] } },
      combined["legalwork-plugins-original-capture"],
      { package: combined["legalwork-plugins-mandatory-tail"], options: { plugins: [
        { id: "legalwork.tool-image-originals" },
        { id: "legalwork.managed-config", options: { settingsPath, agentDefinitions: true } },
        { id: "legalwork.model-catalog", options: { connectionProviders: await orgChatProviderTemplates(config), azureCatalogPath: modelCatalogFor(config).engineFilePath } },
        { id: "legalwork.commands", options: { settingsPath } },
        { id: "legalwork.org-policy-guard" },
        ...(config.agentSandboxEnabled ? [{ id: "legalwork.sandbox" }] : []),
        // Observe the final permission effect so a denied native MCP call has
        // an accurate human-facing status without changing its authorization.
        { id: "legalwork.legalmemory-access", options: { settingsPath } },
      ] } },
    ];
    const content = JSON.stringify({ ...sharedConfiguration, $schema: "https://opencode.ai/config.json", update: "disable",
      plugins: [...sharedPlugins, ...commonPlugins] });
    await writeGeneratedConfigFile(path, content);
    // The final process-owned directives restore mandatory guards even when a
    // trusted authored document removes plugins. The command adapter enforces
    // shell permissions; the agent adapter excludes verified old bundled copies
    // while preserving the native declaration fold. Native MCP loading remains.
    await writeGeneratedConfigFile(mandatoryRuntimeConfigFilePath(config), JSON.stringify({
      // ConfigWebSearch runs after external plugins. Project settings must
      // never replace the managed provider or enable random provider selection.
      plugins: [...mandatoryPlugins, "-opencode.config.command", "-opencode.config.agent",
        ...(config.agentSandboxEnabled ? ["-opencode.config.websearch"] : [])],
    }));
    await writeOrgPolicyEngineLayer(config, await buildOrgPolicyEngineLayerFor(config, workspaceId));
    // The shared document lives outside the native configuration directory.
    // Signal the completed publication inside its recursive watch as well: an
    // atomic replacement alone can be missed by the explicit-file watch.
    await writeGeneratedConfigFile(join(orgPolicyEngineDir(config), "runtime-config.revision"), createHash("sha256").update(content).update(settingsContent).digest("hex"));
    publishedSettings.set(config, published);
  };
  const publication = queueRuntimePublication(path, job, !!target);
  if (config.engineProjectsOnDemand) {
    const activated = target?.id ?? workspaceId;
    if (target || (config.workspaces.some(workspace => workspace.id === activated) && !activationsFor(config).has(activated))) trackActivation(config, activated, publication);
  }
  await publication;
  return path;
}

const deferredRuntimePublications = new Map<string, number>();

/** Install a complete library change before publishing it. Individual connector
 * writes must not each rebuild every project's settings or expose half-written
 * plugin resources to native file watching. Other write/revocation listeners
 * still run normally; only this process's automatic file refresh is deferred. */
export async function publishRuntimeConfigChanges<T>(config: ServerConfig, workspaceId: string, update: () => Promise<T>, target?: WorkspaceInfo): Promise<T> {
  const path = legalworkRuntimeConfigFilePath(config);
  const key = target ? JSON.stringify([path, target.id]) : path;
  deferredRuntimePublications.set(key, (deferredRuntimePublications.get(key) ?? 0) + 1);
  try {
    await fileWriteQueue.get(path)?.catch(() => undefined);
    return await update();
  }
  finally {
    const remaining = deferredRuntimePublications.get(key)! - 1;
    if (remaining) deferredRuntimePublications.set(key, remaining);
    else {
      deferredRuntimePublications.delete(key);
      // Also publish a rollback after a failed install.
      await writeLegalworkRuntimeConfigFile(config, workspaceId, target);
    }
  }
}

/** Keep derived files fresh on runtime DB writes. Returns an unsubscribe that
 * also waits for the last queued publication. */
export function keepLegalworkRuntimeConfigFileFresh(config: ServerConfig, workspaceId: string): () => Promise<void> {
  const database = runtimeDbPath(config);
  let pending = Promise.resolve();
  const unsubscribe = onRuntimeOpencodeConfigWrite((writeConfig, writtenWorkspaceId) => {
    if (runtimeDbPath(writeConfig) !== database || runtimeDbPath(config) !== database) return;
    // Global tool-permission, personalisation and connector writes affect
    // every workspace's derived config.
    if (!config.workspaces.some(workspace => workspace.id === writtenWorkspaceId)
      && ![GLOBAL_TOOL_PERMISSIONS_ID, GLOBAL_PERSONALIZATION_ID, GLOBAL_MCP_ID].includes(writtenWorkspaceId)) return;
    const path = legalworkRuntimeConfigFilePath(config);
    if (deferredRuntimePublications.has(path) || deferredRuntimePublications.has(JSON.stringify([path, writtenWorkspaceId]))) return;
    // On demand, a project's own write republishes only that project, and an
    // unpublished project reads its current settings on first use.
    const project = config.engineProjectsOnDemand && writtenWorkspaceId !== workspaceId
      ? config.workspaces.find(workspace => workspace.id === writtenWorkspaceId) : undefined;
    if (project && !activeEngineProjects(config).includes(project)) return;
    // Each engine owns its generated files and process policy even when two
    // LegalWork instances observe the same shared settings database.
    pending = (project ? writeLegalworkRuntimeConfigFile(config, project.id, project) : writeLegalworkRuntimeConfigFile(config, workspaceId)).then(() => undefined, () => undefined);
  });
  return async () => { unsubscribe(); await pending; };
}
