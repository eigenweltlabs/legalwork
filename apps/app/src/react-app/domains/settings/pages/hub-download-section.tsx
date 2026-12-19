/** @jsxImportSource react */
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FirmHubItem, FirmHubSkillFile } from "@legalwork/types/firm-hub";
import {
  Blocks,
  BookOpen,
  Check,
  Download,
  Loader2,
  Pin,
  Plug,
  RefreshCw,
  Trash2,
  Upload,
  Workflow,
} from "lucide-react";
import { Badge, Button, Card, Row, Spinner } from "@legalwork/ui/react";

import { toast } from "@/components/ui/sonner";
import { ConfirmModal } from "@/react-app/design-system/modals/confirm-modal";
import { t } from "@/i18n";
import { presetConfiguration } from "@/app/native-preset";
import type {
  EigenweltHubInstall,
  EigenweltHubItem,
  EigenweltHubKind,
  LegalworkServerClient,
} from "@/app/lib/legalwork-server";
import {
  hasEigenweltFeature,
  useEigenweltEntitlements,
} from "@/react-app/domains/connections/eigenwelt-entitlements";
import { FIRM_HUB_QUERY_KEY, useFirmHub } from "@/react-app/domains/connections/firm-hub";
import { usePremiumUpsell } from "@/react-app/domains/recorder/premium-upsell-context";
import { WORKFLOWS_PER_PAGE, WorkflowPagination } from "./workflow-pagination";
import { IntegrationEmptyState, IntegrationLibraryRow, IntegrationLibrarySearchContext, useIntegrationLibraryLayout } from "./integration-library";
import { FirmSkillDialog } from "./firm-skill-dialog";
import { workflowDisplayName } from "../state/workflow-document";
import { Button as LibraryButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/**
 * Firm-hub "download" surface for a single kind. Lists the items your firm has
 * shared and lets you install / apply them into this workspace — the pull side
 * of Firm Hub sharing. Self-gating: renders nothing unless the workspace is
 * connected to an Eigenwelt firm that grants the relevant feature, so the host
 * screens (Workflows / Integrations / AI settings) can drop it in
 * unconditionally next to their existing "Share with firm" actions.
 */
export type HubDownloadSectionProps = {
  legalworkClient: LegalworkServerClient | null;
  workspaceId: string | null;
  kind: EigenweltHubKind;
  /** Called after an item is installed / a preset applied so the host can reload the engine. */
  onConfigApplied?: () => void;
  /** Installed team skills retain their read-only instruction/resource viewer. */
  readSkill?: (name: string, path?: string) => Promise<FirmHubSkillFile>;
};

/** Pinned items first (the platform sorts too — this is defensive + stable). */
function sortHubItems(items: EigenweltHubItem[]): EigenweltHubItem[] {
  return [...items].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
}

/** Human title from a hub slug: "nda-review" -> "Nda Review". A prompt set is named by a person already. */
function prettifyName(slug: string, kind?: EigenweltHubKind): string {
  if (kind === "review_set") return slug;
  const words = slug.replace(/[-_]+/g, " ").trim();
  return words.replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Who shared it: name -> email -> a short id fallback. */
function sharedBy(item: EigenweltHubItem): string {
  return item.createdByName || item.createdByEmail || `${item.createdByUserId.slice(0, 10)}…`;
}

function kindMeta(kind: EigenweltHubKind): {
  feature: "admin_hub" | "settings_presets";
  icon: React.ReactNode;
  title: string;
  description?: string;
  empty: string;
} {
  switch (kind) {
    case "skill":
      return {
        feature: "admin_hub",
        icon: <Blocks className="size-4" />,
        title: t("firm_hub.skills"),
        empty: t("firm_hub.empty_skills"),
      };
    case "mcp":
    case "plugin":
    case "integration":
      return {
        feature: "admin_hub",
        icon: <Plug className="size-4" />,
        title: t("firm_hub.integrations"),
        empty: t("firm_hub.empty_integrations"),
      };
    case "review_set":
      return {
        feature: "admin_hub",
        icon: <BookOpen className="size-4" />,
        title: t("firm_hub.review_sets"),
        description: t("firm_hub.review_sets_desc"),
        empty: t("firm_hub.empty_review_sets"),
      };
    case "preset":
      return {
        feature: "settings_presets",
        icon: <Upload className="size-4" />,
        title: t("firm_hub.presets"),
        description: t("firm_hub.presets_desc"),
        empty: t("firm_hub.empty_presets"),
      };
    default:
      return {
        feature: "admin_hub",
        icon: <Blocks className="size-4" />,
        title: t("firm_hub.workflows"),
        description: t("firm_hub.workflows_desc"),
        empty: t("firm_hub.empty_workflows"),
      };
  }
}

export function HubDownloadSection({
  legalworkClient,
  workspaceId,
  kind,
  onConfigApplied,
  readSkill,
}: HubDownloadSectionProps) {
  const meta = kindMeta(kind);
  const layout = useIntegrationLibraryLayout();
  const library = (kind === "skill" || kind === "workflow" || kind === "review_set") && Boolean(layout);
  const librarySearch = useContext(IntegrationLibrarySearchContext);
  const search = librarySearch.query.trim().toLowerCase();
  const source = layout?.source ?? "all";
  const upsell = usePremiumUpsell();
  const entitlementsQuery = useEigenweltEntitlements({ client: legalworkClient, workspaceId });
  const entitled = hasEigenweltFeature(entitlementsQuery.data?.entitlements, meta.feature);
  // Connected = we have a workspace to install into. Entitled = the firm has an
  // active Plus subscription. When connected but NOT entitled we show an upsell
  // that opens the Plus modal, rather than an empty list.
  const connected = Boolean(legalworkClient && workspaceId);
  const active = connected && entitled && !(library && source === "personal");

  const listQuery = useQuery({
    queryKey: ["eigenwelt-hub", kind, workspaceId],
    enabled: active,
    queryFn: async () => (await legalworkClient!.hubList(workspaceId!, kind)).items,
  });
  const installsQuery = useQuery({
    queryKey: ["eigenwelt-hub-installs", workspaceId],
    enabled: active,
    queryFn: async () => (await legalworkClient!.hubInstalls(workspaceId!)).installs,
  });
  const installs = installsQuery.data ?? {};
  // Connectors, skills, workflows and prompt sets follow the firm's hub
  // (server firm-hub.ts): what the admin installed for everyone is in, the
  // member adds what the firm offers, and nothing is copied.
  const followsHub = kind === "mcp" || kind === "skill" || kind === "workflow" || kind === "review_set";
  const queryClient = useQueryClient();
  const revision = layout?.revision ?? 0;
  useEffect(() => {
    if (!library || !active || revision === 0) return;
    void queryClient.invalidateQueries({ queryKey: ["eigenwelt-hub", kind, workspaceId] });
    void queryClient.invalidateQueries({ queryKey: FIRM_HUB_QUERY_KEY });
  }, [active, library, revision, kind, workspaceId, queryClient]);
  const firmHub = useFirmHub(active && followsHub ? legalworkClient : null);
  const firmItems = new Map((firmHub.data?.items ?? []).map((item) => [item.id, item]));
  const rawItems = listQuery.data ?? [];
  // "Filter by team member" — distinct sharers present in the shared list.
  const [memberFilter, setMemberFilter] = useState<string | null>(null);
  const members = useMemo(() => {
    const map = new Map<string, string>();
    for (const it of rawItems) map.set(it.createdByUserId, sharedBy(it));
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [rawItems]);
  const items = sortHubItems(
    memberFilter ? rawItems.filter((it) => it.createdByUserId === memberFilter) : rawItems,
  ).filter(item => !library || !search || `${item.name} ${prettifyName(item.name)} ${item.description}`.toLowerCase().includes(search));
  if (library) items.sort((a, b) => {
    const installed = (item: EigenweltHubItem) => { const firm = firmItems.get(item.id); return firm?.installation === "automatic" || firm?.added ? 1 : 0; };
    return installed(b) - installed(a);
  });
  const [page, setPage] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const lastPage = Math.max(0, Math.ceil(items.length / WORKFLOWS_PER_PAGE) - 1);
  const currentPage = Math.min(page, lastPage);
  const visibleItems = kind === "workflow" ? items.slice(currentPage * WORKFLOWS_PER_PAGE, (currentPage + 1) * WORKFLOWS_PER_PAGE) : items;
  useEffect(() => { setPage(0); }, [workspaceId, kind, memberFilter, search, source]);
  useEffect(() => { setPage((value) => Math.min(value, lastPage)); }, [lastPage]);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = 0; }, [currentPage, memberFilter]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingInstall, setPendingInstall] = useState<{
    item: EigenweltHubItem;
    wasInstalled: boolean;
  } | null>(null);

  const installStateFor = (
    item: EigenweltHubItem,
  ): { record?: EigenweltHubInstall; updateAvailable: boolean } => {
    const record = installs[item.id];
    return { record, updateAvailable: Boolean(record && record.version < item.version) };
  };

  const runInstall = async (item: EigenweltHubItem, wasInstalled: boolean) => {
    if (!legalworkClient || !workspaceId) return;
    setBusyId(item.id);
    try {
      const result = await legalworkClient.hubInstall(workspaceId, item.id, { allowOverwrite: true });
      toast.success(t(wasInstalled ? "firm_hub.updated" : "firm_hub.installed", { name: result.name }));
      await installsQuery.refetch();
      onConfigApplied?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("firm_hub.install_failed"));
    } finally {
      setBusyId(null);
    }
  };

  const applyPreset = async (item: EigenweltHubItem, wasInstalled: boolean) => {
    if (!legalworkClient || !workspaceId) return;
    setBusyId(item.id);
    try {
      const detail = await legalworkClient.hubGet(workspaceId, item.id);
      if (!detail.payload || typeof detail.payload !== "object" || Array.isArray(detail.payload)) {
        throw new Error(t("firm_hub.preset_invalid"));
      }
      const current = await legalworkClient.getConfig(workspaceId);
      const prepared = presetConfiguration(Object.fromEntries(Object.entries(detail.payload)), current.providerDisplay);
      await legalworkClient.patchConfig(workspaceId, { opencode: prepared.configuration });
      // Presets apply from settings (not the install route), so record the pulled
      // version here to power "update available" on the next visit.
      await legalworkClient.hubRecordInstall(workspaceId, {
        id: item.id,
        version: detail.version,
        kind: "preset",
        name: item.name,
      });
      toast.success(t(wasInstalled ? "firm_hub.updated" : "firm_hub.preset_applied", { name: item.name }));
      if (prepared.requiresSetup.length) toast.info(t("firm_hub.preset_setup_required"));
      await installsQuery.refetch();
      onConfigApplied?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("firm_hub.preset_apply_failed"));
    } finally {
      setBusyId(null);
    }
  };

  const setAdded = async (item: EigenweltHubItem, added: boolean) => {
    if (!legalworkClient) return;
    setBusyId(item.id);
    try {
      queryClient.setQueryData(FIRM_HUB_QUERY_KEY, await legalworkClient.setFirmHubAdded(item.id, added));
      toast.success(t(added ? "firm_hub.added" : "firm_hub.removed", { name: prettifyName(item.name, item.kind) }));
      onConfigApplied?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("firm_hub.add_failed"));
    } finally {
      setBusyId(null);
    }
  };

  const runDelete = async (item: EigenweltHubItem) => {
    if (!legalworkClient || !workspaceId) return;
    setBusyId(item.id);
    try {
      await legalworkClient.hubDelete(workspaceId, item.id);
      toast.success(t("firm_hub.unshared", { name: item.name }));
      await Promise.all([listQuery.refetch(), installsQuery.refetch()]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("firm_hub.delete_failed"));
    } finally {
      setBusyId(null);
    }
  };

  // No workspace to install into — nothing to render.
  if (library && source === "personal") return null;
  const LibraryIcon = kind === "workflow" ? Workflow : kind === "review_set" ? BookOpen : Blocks;
  const libraryEmpty = <IntegrationEmptyState icon={LibraryIcon} title={search ? t(kind === "workflow" ? "workflows.no_matches" : kind === "review_set" ? "review.library_empty" : "integrations.no_skill_matches") : meta.empty} description={search ? t("integrations.search_hint") : undefined} />;
  if (!connected) return library && (source === "team" || !librarySearch.hasOtherResults) ? libraryEmpty : null;

  // Connected but not on Plus: show the upsell, which opens the Plus modal.
  if (!entitled) {
    if (library && source !== "team") return librarySearch.hasOtherResults ? null : libraryEmpty;
    return (
      <div className="space-y-2">
        {!library ? <div className="flex items-center gap-2 text-ink">
          {meta.icon}
          <h3 className="text-md font-semibold">{meta.title}</h3>
        </div> : null}
        {!library && meta.description ? <p className="text-sm text-subtext">{meta.description}</p> : null}
        <button
          type="button"
          onClick={() => upsell.open()}
          className="flex w-full flex-col items-start gap-1 rounded-2xl border border-dashed border-subtle bg-sunken/40 px-4 py-5 text-left transition-colors hover:border-brand/50 hover:bg-hover"
        >
          <span className="text-sm font-medium text-ink">{t("firm_hub.upsell_title")}</span>
          <span className="text-xs text-subtext">{t("firm_hub.upsell_body")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className={library ? "space-y-1 empty:hidden" : kind === "workflow" ? "flex h-full min-h-0 flex-col gap-2" : "space-y-2"}>
      {library ? <>
        {listQuery.isLoading ? <p role="status" className="text-sm text-muted-foreground">{t("firm_hub.loading")}</p> : null}
        {listQuery.error ? <p role="alert" className="text-sm text-destructive">{listQuery.error.message}</p> : null}
        {items.length ? <TeamLibraryRows items={kind === "workflow" ? visibleItems : items} firmItems={firmItems} busyId={busyId} read={readSkill} onAdd={item => { if (kind === "review_set") void setAdded(item, true); else setPendingInstall({ item, wasInstalled: false }); }} onRemove={item => void setAdded(item, false)} />
          : !librarySearch.hasOtherResults && !listQuery.isLoading && !listQuery.error ? libraryEmpty : null}
        {kind === "workflow" ? <WorkflowPagination page={currentPage} total={items.length} onPageChange={setPage} /> : null}
      </> : <>
      <div className="flex items-center gap-2 text-ink">
        {meta.icon}
        <h3 className="text-md font-semibold">{meta.title}</h3>
      </div>
      {meta.description ? <p className="text-sm text-subtext">{meta.description}</p> : null}
      {members.length > 1 ? (
        <div className="flex items-center gap-2">
          <span className="text-xs text-subtext">{t("firm_hub.filter_by_member")}</span>
          <Select
            value={memberFilter ?? ""}
            items={[{ value: "", label: t("firm_hub.all_members") }, ...members.map((member) => ({ value: member.id, label: member.label }))]}
            onValueChange={(value) => setMemberFilter(value || null)}
          >
            <SelectTrigger size="sm" aria-label={t("firm_hub.filter_by_member")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value="">{t("firm_hub.all_members")}</SelectItem>
              {members.map((member) => (
                <SelectItem key={member.id} value={member.id}>
                  {member.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      <div ref={listRef} className={kind === "workflow" ? "min-h-0 flex-1 overflow-y-auto" : undefined}>
      <Card padding="none">
        {listQuery.isLoading ? (
          <div className="flex items-center gap-2 px-4 py-6 text-subtext">
            <Spinner size="sm" /> {t("firm_hub.loading")}
          </div>
        ) : items.length === 0 ? (
          <div className="px-4 py-6 text-base text-subtext">{meta.empty}</div>
        ) : (
          <div className="divide-y divide-subtle">
            {visibleItems.map((item) => {
              const { record, updateAvailable } = installStateFor(item);
              const isPreset = kind === "preset";
              // A prompt set is text, not code: it is added as the member's own copy, without the executable warning.
              const isReviewSet = kind === "review_set";
              return (
                <HubItemRow
                  key={item.id}
                  item={item}
                  hub={followsHub ? { item: firmItems.get(item.id) ?? null, onAdd: () => {
                    // A prompt set is text, not code: it is added without the warning.
                    if (isReviewSet) void setAdded(item, true);
                    else setPendingInstall({ item, wasInstalled: false });
                  }, onRemove: () => void setAdded(item, false) } : undefined}
                  busy={busyId === item.id}
                  installed={Boolean(record)}
                  updateAvailable={updateAvailable}
                  installedLabel={isPreset ? t("firm_hub.applied_badge") : t("firm_hub.installed_badge")}
                  actionIcon={<Download className="size-4" />}
                  actionLabel={item.kind === "plugin" && !item.pinned ? t("hub_download.admin_approval") : isPreset ? t("firm_hub.apply") : isReviewSet ? t("firm_hub.add_review_set") : t("firm_hub.install")}
                  actionDisabled={item.kind === "plugin" && !item.pinned}
                  reactionLabel={isPreset ? t("firm_hub.reapply") : t("firm_hub.reinstall")}
                  onAction={() => {
                    if (isPreset) void applyPreset(item, Boolean(record));
                    else if (isReviewSet) void runInstall(item, Boolean(record));
                    else setPendingInstall({ item, wasInstalled: Boolean(record) });
                  }}
                  onDelete={() => void runDelete(item)}
                />
              );
            })}
          </div>
        )}
      </Card>
      </div>
      {kind === "workflow" ? <WorkflowPagination page={currentPage} total={items.length} onPageChange={setPage} /> : null}
      </>}
      <ConfirmModal
        open={pendingInstall !== null}
        title={followsHub ? t("firm_hub.add_review_title", { name: pendingInstall ? prettifyName(pendingInstall.item.name) : "" }) : pendingInstall?.wasInstalled ? t("hub_download.review_update") : t("hub_download.review_install")}
        message={pendingInstall && followsHub ? t("firm_hub.add_review_body", { sharer: sharedBy(pendingInstall.item) }) : pendingInstall ? (
          <span>
            <strong>{prettifyName(pendingInstall.item.name)}</strong> was shared by {sharedBy(pendingInstall.item)}. Skills can change agent behavior and plugins execute code. Installing may replace a local item with the same name.
            {pendingInstall.item.hasSecret && pendingInstall.item.canAccessSecret ? t("hub_download.shared_credential") : ""}
          </span>
        ) : ""}
        confirmLabel={followsHub ? t("firm_hub.add") : pendingInstall?.wasInstalled ? t("hub_download.trust_update") : t("hub_download.trust_install")}
        cancelLabel={t("common.cancel")}
        variant="warning"
        onCancel={() => setPendingInstall(null)}
        onConfirm={() => {
          const pending = pendingInstall;
          setPendingInstall(null);
          if (pending && followsHub) void setAdded(pending.item, true);
          else if (pending) void runInstall(pending.item, pending.wasInstalled);
        }}
      />
    </div>
  );
}

/** The full team catalogue uses the same rows as personal skills, including optional items. */
function TeamLibraryRows(props: {
  items: EigenweltHubItem[];
  firmItems: Map<string, FirmHubItem>;
  busyId: string | null;
  read?: (name: string, path?: string) => Promise<FirmHubSkillFile>;
  onAdd: (item: EigenweltHubItem) => void;
  onRemove: (item: EigenweltHubItem) => void;
}) {
  const [selected, setSelected] = useState<EigenweltHubItem | null>(null);
  const selectedFirm = selected ? props.firmItems.get(selected.id) : undefined;
  const installed = selectedFirm?.installation === "automatic" || selectedFirm?.added;
  return <div className="space-y-1">
    {props.items.map(item => {
      const firm = props.firmItems.get(item.id);
      const Icon = item.kind === "workflow" ? Workflow : item.kind === "review_set" ? BookOpen : Blocks;
      return <IntegrationLibraryRow key={item.id} name={item.kind === "workflow" ? workflowDisplayName(item.name) : prettifyName(item.name, item.kind)} description={item.description} source={t("firm_hub.scope_team")} busy={props.busyId === item.id}
        icon={<span className="grid size-9 shrink-0 place-items-center rounded-xl border border-border"><Icon className="size-4 text-muted-foreground" /></span>}
        onOpen={() => setSelected(item)}
        onRemove={firm?.installation === "optional" && firm.added ? () => props.onRemove(item) : undefined}
        actions={firm?.installation === "optional" && !firm.added ? <DropdownMenuItem onClick={() => props.onAdd(item)}><Download />{t("firm_hub.add")}</DropdownMenuItem> : undefined} />;
    })}
    {selected && installed && props.read ? <FirmSkillDialog name={selected.name} added={selectedFirm?.installation === "optional"} read={props.read} onClose={() => setSelected(null)} /> : <Dialog open={Boolean(selected)} onOpenChange={open => { if (!open) setSelected(null); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{selected ? prettifyName(selected.name) : ""}</DialogTitle><DialogDescription>{selected?.description}</DialogDescription></DialogHeader>
        <p className="text-sm text-muted-foreground">{t(selectedFirm?.installation === "automatic" ? "firm_hub.installed_for_everyone" : "integrations.team_optional")}</p>
        <DialogFooter><LibraryButton variant="outline" onClick={() => setSelected(null)}>{t("common.close")}</LibraryButton>{selected && selectedFirm?.installation === "optional" && !selectedFirm.added ? <LibraryButton onClick={() => { props.onAdd(selected); setSelected(null); }}>{t("firm_hub.add")}</LibraryButton> : null}</DialogFooter>
      </DialogContent>
    </Dialog>}
  </div>;
}

function HubItemRow(props: {
  item: EigenweltHubItem;
  /** An item the firm's hub keeps: who gets it decides what the member can do with it. */
  hub?: { item: FirmHubItem | null; onAdd: () => void; onRemove: () => void };
  busy: boolean;
  installed: boolean;
  updateAvailable: boolean;
  /** Badge shown when installed & current (default "Installed"). */
  installedLabel?: string;
  actionIcon: React.ReactNode;
  actionLabel: string;
  actionDisabled?: boolean;
  /** Low-emphasis label when already installed & current (Reinstall / Re-apply). */
  reactionLabel: string;
  onAction: () => void;
  onDelete: () => void;
}) {
  const { item, busy, installed, updateAvailable } = props;
  const spinner = <Loader2 className="size-4 animate-spin" />;

  let mainButton: React.ReactNode;
  let badge: React.ReactNode = null;
  if (props.hub) {
    const firm = props.hub.item;
    if (firm?.installation === "automatic") {
      badge = (
        <Badge tone="success" size="sm">
          <Check className="size-3" /> {t("firm_hub.installed_for_everyone")}
        </Badge>
      );
    } else if (firm?.added) {
      badge = (
        <Badge tone="success" size="sm">
          <Check className="size-3" /> {t("firm_hub.added_badge")}
        </Badge>
      );
      mainButton = (
        <Button variant="ghost" size="sm" disabled={busy} onClick={props.hub.onRemove}>
          {busy ? spinner : null} {t("firm_hub.remove")}
        </Button>
      );
    } else {
      mainButton = (
        <Button variant="secondary" size="sm" disabled={busy} onClick={props.hub.onAdd}>
          {busy ? spinner : <Download className="size-4" />} {t("firm_hub.add")}
        </Button>
      );
    }
  } else if (updateAvailable) {
    mainButton = (
      <Button variant="primary" size="sm" disabled={busy || props.actionDisabled} onClick={props.onAction}>
        {busy ? spinner : <RefreshCw className="size-4" />} {t("firm_hub.update")}
      </Button>
    );
  } else if (installed) {
    mainButton = (
      <Button variant="ghost" size="sm" disabled={busy || props.actionDisabled} onClick={props.onAction}>
        {busy ? spinner : <RefreshCw className="size-4" />} {props.reactionLabel}
      </Button>
    );
  } else {
    mainButton = (
      <Button variant="secondary" size="sm" disabled={busy || props.actionDisabled} onClick={props.onAction}>
        {busy ? spinner : props.actionIcon} {props.actionLabel}
      </Button>
    );
  }

  return (
    <Row
      title={
        <span className="flex items-center gap-2">
          {prettifyName(item.name, item.kind)}
          {item.pinned ? (
            <Badge tone="accent" size="sm">
              <Pin className="size-3" /> {t("firm_hub.pinned")}
            </Badge>
          ) : null}
          <span className="text-2xs font-normal text-subtext">by {sharedBy(item)}</span>
        </span>
      }
      description={item.description || undefined}
      trailing={
        <div className="flex items-center gap-1.5">
          {props.hub ? badge : updateAvailable ? (
            <Badge tone="warning" size="sm">
              {t("firm_hub.update_available")}
            </Badge>
          ) : installed ? (
            <Badge tone="success" size="sm">
              <Check className="size-3" /> {props.installedLabel ?? t("firm_hub.installed_badge")}
            </Badge>
          ) : null}
          {mainButton}
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={props.onDelete}
            aria-label={t("firm_hub.unshare")}
            title={t("firm_hub.unshare")}
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      }
    />
  );
}
