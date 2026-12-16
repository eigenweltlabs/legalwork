import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Cloud, FolderPlus, Loader2 } from "lucide-react";
import { connectorDefinitions, connectorIsConnected, connectorIsProjectSource } from "@legalwork/types/connectors";
import type { StorageKind, StorageOAuthProvider, StorageRoot } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { resolveBrandIconSrc } from "../../design-system/extension-icon-src";
import { orgPolicyAllows, useOrgPolicy, useOrgPolicyForbids } from "../connections/org-policy";
import { DriveMark, driveHint, driveName } from "../files/drive-mark";
import { useAddDrive, useStorageChanged } from "../files/storage-folder-picker";
import { ConnectorConfig } from "../settings/connector-config";
import { connectorStatusQuery } from "../settings/connector-status-query";
import { StorageConnectionDialog } from "../settings/pages/file-storage-view";
import { storageIcons, storageKinds, storageLabel } from "../settings/pages/storage-providers";
import { CoverBackButton, OnboardingCover, StepDots } from "./onboarding-cover";
import type { OnboardingProgress } from "./onboarding-steps";

type Source = typeof connectorDefinitions[number];
type StorageChoice = { kind: StorageKind; provider?: StorageOAuthProvider };

function Brand({ slug }: { slug: string }) {
  const src = resolveBrandIconSrc(undefined, slug);
  return src ? <img src={src} alt="" className="size-5 object-contain" /> : <Cloud className="size-5" />;
}

function Status({ connected, activate }: { connected: boolean; activate?: boolean }) {
  return connected
    ? <span className="inline-flex items-center gap-1 text-xs font-medium text-green-11"><Check className="size-3.5" />{t("connectors.connected")}</span>
    : <span className="rounded-full bg-muted px-3 py-1.5 text-xs font-medium group-hover:bg-background">{t(activate ? "onboarding.activate" : "catalog.connect")}</span>;
}

function ConnectionRow({ name, icon, onClick, detail, action, disabled }: {
  name: string; icon: ReactNode; onClick?: () => void; detail?: string; action?: ReactNode; disabled?: boolean;
}) {
  const content = <>
    <span className="grid size-6 shrink-0 place-items-center text-muted-foreground">{icon}</span>
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium">{name}</span>
      {detail && <span className="block truncate text-xs text-muted-foreground">{detail}</span>}
    </span>
    {action ?? <Status connected={false} />}
  </>;
  const layout = "group flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left";
  if (!onClick) return <div className={layout}>{content}</div>;
  return <button type="button" disabled={disabled} onClick={onClick}
    className={layout + " enabled:hover:bg-muted/50 focus-visible:bg-muted/60 disabled:opacity-60"}>{content}</button>;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section className="mt-5">
    <h2 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h2>
    <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">{children}</div>
  </section>;
}

// Saving a detected disk changes its id and moves it to the saved roots on the server.
// The mount path and display name stay the same throughout the transition.
function driveKey(root: StorageRoot) {
  return root.localPath || root.id;
}

function StorageSources({ client, workspaceId, children }: {
  client: LegalworkServerClient; workspaceId: string; children: ReactNode;
}) {
  const roots = useQuery({
    queryKey: ["files-roots", client.baseUrl, workspaceId],
    queryFn: () => client.storageRoots(workspaceId), retry: false,
  });
  const providers = useQuery({
    queryKey: ["storage-oauth-providers", workspaceId],
    queryFn: () => client.storageOAuthProviders(workspaceId), retry: false,
  });
  const [choice, setChoice] = useState<StorageChoice | "more" | null>(null);
  const add = useAddDrive(client, workspaceId);
  const refresh = useStorageChanged();
  const locations = roots.data?.roots ?? [];
  const drives = locations
    .filter(root => (root.kind === "disk" && root.localPath) || root.kind === "drive")
    .sort((a, b) => a.name.localeCompare(b.name) || driveKey(a).localeCompare(driveKey(b)));
  const extra = locations.filter(root => root.kind !== "disk" && root.kind !== "drive" && root.kind !== "linked" && root.kind !== "firm" && !root.id.startsWith("connector:"));
  const others = (providers.data?.providers ?? []).filter(provider => !connectorDefinitions.some(source => source.id === provider.id));
  const open = async (target: StorageChoice) => {
    if (await orgPolicyAllows("storage.allowPersonal")) setChoice(target);
  };
  return <>
    {roots.isLoading && <p role="status" className="mt-4 text-sm text-muted-foreground">{t("onboarding.find_drives")}</p>}
    {roots.isError && <p role="alert" className="mt-4 text-sm text-muted-foreground">{t("onboarding.drives_error")} <Button variant="link" onClick={() => void roots.refetch()}>{t("projects.templates.reload")}</Button></p>}
    {drives.length > 0 && <Group title={t("onboarding.on_device")}>
      {drives.map(root => <ConnectionRow key={driveKey(root)} icon={<DriveMark root={root} />} name={driveName(root)} detail={driveHint(root)}
        disabled={add.isPending} action={add.isPending && add.variables.id === root.id ? <Loader2 className="size-4 animate-spin" /> : <Status connected={root.kind === "drive"} />}
        onClick={root.kind === "drive" ? undefined : async () => { if (await orgPolicyAllows("storage.allowPersonal")) add.mutate(root); }} />)}
    </Group>}
    {add.error && <p role="alert" className="mt-2 text-sm text-destructive">{add.error.message || t("storage.failed")}</p>}
    <Group title={t("onboarding.online_storage")}>
      {extra.map(root => <ConnectionRow key={root.id} name={root.name} icon={<DriveMark root={root} />} action={<Status connected />} />)}
      {children}
      <ConnectionRow name={t("onboarding.other_storage")} icon={<FolderPlus className="size-5" strokeWidth={1.6} />}
        onClick={() => setChoice("more")} action={<ChevronRight className="size-4 text-muted-foreground" />} />
    </Group>
    <p className="mt-3 text-xs leading-5 text-muted-foreground">{t("files.storage_access")}</p>
    {choice === "more" ? <Dialog open onOpenChange={open => { if (!open) setChoice(null); }}>
      <DialogContent className="max-h-[85dvh] grid-cols-1 gap-0 overflow-y-auto rounded-3xl p-6 sm:max-w-[460px]">
        <DialogHeader><DialogTitle className="pe-8 text-xl font-medium tracking-tight">{t("onboarding.other_storage")}</DialogTitle></DialogHeader>
        {others.length > 0 && <Group title={t("storage.oauth_provider")}>
          {others.map(provider => <ConnectionRow key={provider.id} name={provider.name} icon={<Brand slug={provider.id} />}
            onClick={() => void open({ kind: "oauth", provider })} />)}
        </Group>}
        <Group title={t("onboarding.network_storage")}>
          {storageKinds.map(kind => {
            const Icon = storageIcons[kind];
            return <ConnectionRow key={kind} name={storageLabel(kind)} icon={<Icon className="size-5" strokeWidth={1.6} />} onClick={() => void open({ kind })} />;
          })}
        </Group>
      </DialogContent>
    </Dialog> : choice && <StorageConnectionDialog {...choice} client={client} workspaceId={workspaceId}
      onBack={() => setChoice("more")} onClose={() => setChoice(null)} onSaved={() => void refresh()} />}
  </>;
}

export function ConnectionsStep({ stage, client, workspaceId, progress, onBack, onDone, preview, suggestions }: {
  stage: "mail" | "storage"; client: LegalworkServerClient | null; workspaceId: string;
  suggestions?: { enabled: boolean; setEnabled: (enabled: boolean) => void };
  progress: OnboardingProgress; onBack?: () => void; onDone: (suggestProjects: boolean) => void; preview?: () => void;
}) {
  const [selected, setSelected] = useState<Source | null>(null);
  const cache = useQueryClient();
  const refreshStorage = useStorageChanged();
  const status = useQuery(connectorStatusQuery(client));
  const storageOff = useOrgPolicyForbids("storage.allowPersonal");
  const builtIn = useOrgPolicy("extensions.builtIn")?.value;
  const blocked = (id: string) => Object.entries(builtIn ?? {}).some(([key, enabled]) => key === id && enabled === false);
  const showSuggestions = stage === "storage" && (preview || status.data?.connectors.some(
    item => !blocked(item.id) && connectorIsProjectSource(item, !storageOff),
  ));
  const activation = useMutation({
    mutationFn: async ({ id, connectionId }: { id: string; connectionId: string }) => {
      if (!client?.canApprove || blocked(id)) throw new Error(t("connectors.failed"));
      const result = await client.connectorActivation(id, connectionId, true);
      if (!result.active) throw new Error(t("connectors.failed"));
    },
    onSuccess: () => cache.removeQueries({ predicate: query => query.queryKey[0] === "calendar" &&
      (query.queryKey.includes("connections") || query.queryKey.includes("connected-events")) }),
    onSettled: async () => { await status.refetch(); },
  });
  const closeDialog = () => {
    setSelected(null);
    void status.refetch();
    if (selected?.kind === "files") void refreshStorage();
  };
  const rows = (kind: Source["kind"]) => connectorDefinitions.filter(source => source.kind === kind).map(source => {
    const saved = status.data?.connectors.find(item => item.id === source.id);
    const connected = Boolean(saved && connectorIsConnected(saved));
    const off = blocked(source.id);
    const shared = source.id === "outlook" || source.id === "outlook-calendar";
    const account = shared && saved && !connected && saved.connections.length === 1 && !saved.connections[0].needsReconnect
      ? saved.connections[0] : null;
    const pending = activation.isPending && activation.variables.id === source.id;
    return <ConnectionRow key={source.id} name={source.name} icon={<Brand slug={source.icon} />}
      disabled={off || (shared && activation.isPending) || (!preview && !client?.canApprove)}
      action={off ? <span className="text-xs text-muted-foreground">{t("mcp.builtins_blocked")}</span>
        : pending ? <Loader2 className="size-4 animate-spin" /> : <Status connected={connected} activate={Boolean(account)} />}
      onClick={async () => {
        if (preview) return preview();
        if (activation.isError) activation.reset();
        if (account) return activation.mutate({ id: source.id, connectionId: account.id });
        if (kind !== "files" || await orgPolicyAllows("storage.allowPersonal")) setSelected(source);
      }} />;
  });
  const mail = stage === "mail";
  return <OnboardingCover compact>
    <StepDots {...progress} />
    <h1 className="text-balance text-[32px] font-medium leading-[1.15] tracking-[-0.04em]">{t(mail ? "onboarding.mail_title" : "onboarding.files_title")}</h1>
    <p className="mt-3 text-sm leading-relaxed text-dls-secondary">{t(mail ? "onboarding.mail_intro" : "onboarding.files_intro")}</p>
    {mail ? <>
      <Group title={t("onboarding.email")}>{rows("mail")}</Group>
      <Group title={t("onboarding.calendars")}>{rows("calendar")}</Group>
      {activation.isError && <p role="alert" className="mt-2 text-sm text-destructive">
        {t("onboarding.activation_failed", { name: connectorDefinitions.find(item => item.id === activation.variables.id)?.name ?? "" })}
      </p>}
    </> : storageOff ? <p className="mt-5 text-sm">{t("org_policy.storage_off")}</p>
      : client?.canApprove && workspaceId ? <StorageSources client={client} workspaceId={workspaceId}>{rows("files")}</StorageSources>
      : <Group title={t("onboarding.online_storage")}>{rows("files")}</Group>}
    {!preview && (!client?.canApprove || status.isError) && <p role="alert" className="mt-3 text-sm text-muted-foreground">{t("connectors.server_required")}</p>}
    {showSuggestions && suggestions && <label className="mt-4 flex cursor-pointer items-start gap-4 py-1">
      <span className="flex-1">
        <span className="block text-sm font-medium">{t("onboarding.suggest_projects")}</span>
        <span className="mt-1 block text-xs leading-5 text-muted-foreground">
          {t("onboarding.suggestions_cloud")}
        </span>
      </span>
      <Switch className="mt-0.5" checked={suggestions.enabled} onCheckedChange={suggestions.setEnabled} aria-label={t("onboarding.suggest_projects")} />
    </label>}
    <div className="sticky bottom-0 z-10 bg-background pb-3 pt-5">
      <Button size="lg" className="h-11 w-full rounded-lg" onClick={() => onDone(Boolean(showSuggestions && suggestions?.enabled))}>{t("onboarding.continue")}</Button>
      <div className="mt-3 flex items-center justify-center gap-4">
        {onBack && <CoverBackButton label={t("onboarding.back")} onClick={onBack} />}
        <p className="text-center text-xs text-muted-foreground">{t("onboarding.connect_later")}</p>
      </div>
    </div>
    {selected && !blocked(selected.id) && !(selected.kind === "files" && storageOff) && <Dialog open onOpenChange={open => {
      if (!open) closeDialog();
    }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle className="flex items-center gap-2"><Brand slug={selected.icon} />{selected.name}</DialogTitle></DialogHeader>
        {selected.id === "outlook" && !blocked("outlook-calendar") && !status.data?.connectors.find(item => item.id === "outlook")?.connections.length &&
          <p className="text-sm text-muted-foreground">{t("onboarding.outlook_calendar")}</p>}
        <ConnectorConfig key={selected.id} id={selected.id} presentation="dialog" legalworkServerClient={client}
          onConnected={(account, reconnect) => {
            closeDialog();
            if (selected.id === "outlook" && !reconnect && account && !account.needsReconnect && !blocked("outlook-calendar")) {
              activation.mutate({ id: "outlook-calendar", connectionId: account.id });
            }
          }} />
      </DialogContent>
    </Dialog>}
  </OnboardingCover>;
}
