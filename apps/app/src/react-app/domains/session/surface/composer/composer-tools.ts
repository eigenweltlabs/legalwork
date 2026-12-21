import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { ImportedPlugin } from "@/app/lib/extension-imports";
import type { McpServerEntry, McpStatusMap, SkillCard } from "@/app/types";
import { resolveConnectorState } from "@/react-app/domains/settings/pages/connector-status";
import type { ComposerConnector } from "./tool-menu";

/** What a composer's plug menu lists for a workspace: its own and the firm's skills, connectors and integrations. */
export function composerTools(client: LegalworkServerClient, workspaceId: string, readStatuses: () => Promise<McpStatusMap>) {
  return {
    integrationClient: client,
    integrationWorkspaceId: workspaceId,
    listSkills: async (): Promise<SkillCard[]> => {
      const [response, firm] = await Promise.all([
        client.listSkills(workspaceId, { includeGlobal: true }),
        client.firmHubSkills().then(result => result.items, () => []),
      ]);
      return [...response.items, ...firm.filter(skill => !response.items.some(own => own.name === skill.name))].map((skill) => ({
        name: skill.name,
        path: skill.path,
        description: skill.description,
        trigger: skill.trigger,
        kind: skill.kind,
        workflowType: skill.workflowType,
        firm: skill.firm,
      } satisfies SkillCard));
    },
    listMcp: async (): Promise<{ servers: ComposerConnector[]; statuses: McpStatusMap }> => {
      const [response, firmHub] = await Promise.all([
        client.listMcp(workspaceId),
        // The firm's connectors run from the firm's own config, not the project's.
        client.firmHub().catch(() => null),
      ]);
      const own = (response.items ?? []).map((entry) => ({
        name: entry.name,
        config: entry.config as McpServerEntry["config"],
      } satisfies McpServerEntry));
      const statuses = await readStatuses().catch((): McpStatusMap => ({}));
      const firm = (firmHub?.items ?? []).flatMap((item): ComposerConnector[] => {
        const connector = item.connector;
        if (!connector || !(item.installation === "automatic" || item.added)) return [];
        if (own.some((entry) => entry.name === connector.serverName)) return [];
        return [{
          name: connector.serverName,
          config: connector.url ? { type: "remote", url: connector.url } : { type: "local" },
          displayName: item.name,
          description: item.description,
          firm: true,
          state: resolveConnectorState({
            enabled: true,
            status: statuses[connector.serverName]?.status,
            needsKey: connector.access === "member" && !connector.hasOwnKey,
            needsSignIn: connector.access === "oauth" && statuses[connector.serverName]?.status !== "connected",
          }),
        }];
      });
      return { servers: [...own, ...firm], statuses };
    },
    listImportedPlugins: async (): Promise<ImportedPlugin[]> => {
      const response = await client.listCloudPlugins(workspaceId);
      return Object.values(response.plugins).sort((left, right) => left.name.localeCompare(right.name));
    },
  };
}
