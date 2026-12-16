import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Loader2, UserRound, X } from "lucide-react";
import type { FolderRole, FolderSharing, FolderSharingInput } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { useTaskMembers } from "../tasks/tasks-queries";

const ROLES: FolderRole[] = ["viewer", "editor", "manager"];
const roleLabel = (role: FolderRole) => ({ viewer: t("files.share_role_viewer"), editor: t("files.share_role_editor"), manager: t("files.share_role_manager") })[role];
const roleOf = (value: unknown) => ROLES.find((role) => role === value);

/**
 * Who has access to a folder of Legal storage, and with which role:
 * people one by one, or the whole firm. Everyone with access sees the folder
 * with everything in it; what the folders above pass down shows below. Only
 * managers change it.
 */
export function FolderShareDialog(props: { client: LegalworkServerClient; workspaceId: string; storageId: string; path: string; name: string; onClose: () => void }) {
  const { client, workspaceId } = props;
  const queries = useQueryClient();
  const key = ["folder-sharing", workspaceId, props.storageId, props.path];
  const sharing = useQuery({ queryKey: key, queryFn: () => client.folderSharing(workspaceId, props.storageId, props.path) });
  const members = useTaskMembers({ client, workspaceId });
  const [draft, setDraft] = useState<FolderSharingInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const data = sharing.data?.state === "ready" ? sharing.data : null;
  useEffect(() => {
    if (data && !draft) setDraft({ access: data.folder.access, orgRole: data.folder.orgRole, members: data.folder.members });
  }, [data, draft]);
  const manager = data?.folder.permission === "manager";
  const nameOf = (userId: string) => {
    const member = members.data?.find((entry) => entry.userId === userId);
    return member?.name?.trim() || member?.email || userId;
  };
  const addable = (members.data ?? []).filter((member) => member.userId !== data?.folder.ownerUserId && !draft?.members.some((grant) => grant.userId === member.userId));
  const changed = Boolean(data && draft && JSON.stringify(draft) !== JSON.stringify({ access: data.folder.access, orgRole: data.folder.orgRole, members: data.folder.members }));
  const save = async () => {
    if (!draft) return;
    setBusy(true); setError("");
    try {
      const next: FolderSharing = await client.saveFolderSharing(workspaceId, props.storageId, props.path, draft);
      queries.setQueryData(key, next);
      toast.success(t("files.share_saved", { name: props.name }));
      props.onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("storage.failed"));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) props.onClose(); }}>
    <DialogContent className="gap-6 rounded-3xl p-7 sm:max-w-lg sm:p-8">
      <DialogHeader>
        <DialogTitle className="text-2xl font-semibold tracking-tight">{t("files.share_title", { name: props.name })}</DialogTitle>
        <DialogDescription>{t("files.share_description")}</DialogDescription>
      </DialogHeader>
      {sharing.isPending ? <div className="flex justify-center p-6 text-muted-foreground"><Loader2 className="size-5 animate-spin" /></div>
        : sharing.error ? <p role="alert" className="text-sm text-destructive">{sharing.error instanceof Error ? sharing.error.message : t("storage.failed")}</p>
        : !data || !draft ? <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm text-muted-foreground">{t("files.share_not_synced")}</p>
        : <div className="space-y-4">
          <div className="flex items-center gap-3">
            <Building2 className="size-4 shrink-0 text-muted-foreground" />
            <label htmlFor="folder-share-firm" className="min-w-0 flex-1 text-sm">{t("files.share_firm")}</label>
            {draft.access === "org" && <RoleSelect value={draft.orgRole} disabled={!manager || busy} onChange={(orgRole) => setDraft({ ...draft, orgRole })} />}
            <Switch id="folder-share-firm" checked={draft.access === "org"} disabled={!manager || busy} onCheckedChange={(on) => setDraft({ ...draft, access: on ? "org" : "members" })} />
          </div>
          <div className="space-y-1 rounded-xl border border-border p-1">
            <Person name={nameOf(data.folder.ownerUserId)} role={t("files.share_owner")} />
            {draft.members.map((grant) => <Person key={grant.userId} name={nameOf(grant.userId)}
              role={<RoleSelect value={grant.role} disabled={!manager || busy} onChange={(role) => setDraft({ ...draft, members: draft.members.map((entry) => entry.userId === grant.userId ? { ...entry, role } : entry) })} />}
              onRemove={manager && !busy ? () => setDraft({ ...draft, members: draft.members.filter((entry) => entry.userId !== grant.userId) }) : undefined} />)}
            {manager && addable.length > 0 && <div className="p-1">
              <Select value={null} items={addable.map((member) => ({ value: member.userId, label: member.name?.trim() || member.email || member.userId }))}
                onValueChange={(value) => { if (typeof value === "string") setDraft({ ...draft, members: [...draft.members, { userId: value, role: "editor" }] }); }}>
                <SelectTrigger className="w-full" disabled={busy}><SelectValue placeholder={t("files.share_add_person")} /></SelectTrigger>
                <SelectContent>{addable.map((member) => <SelectItem key={member.userId} value={member.userId}>{member.name?.trim() || member.email || member.userId}</SelectItem>)}</SelectContent>
              </Select>
            </div>}
          </div>
          {data.inherited.length > 0 && <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t("files.share_inherited")}</p>
            {data.inherited.flatMap((above) => [
              ...(above.access === "org" ? [{ key: `${above.id}:org`, who: t("files.share_firm"), role: roleLabel(above.orgRole), from: above.name }] : []),
              { key: `${above.id}:owner`, who: nameOf(above.ownerUserId), role: t("files.share_owner"), from: above.name },
              ...above.members.map((grant) => ({ key: `${above.id}:${grant.userId}`, who: nameOf(grant.userId), role: roleLabel(grant.role), from: above.name })),
            ]).map((line) => <p key={line.key} className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
              <UserRound className="size-3.5 shrink-0" /><span className="min-w-0 flex-1 truncate">{line.who}</span>
              <span className="shrink-0 text-xs">{t("files.share_inherited_from", { role: line.role, folder: line.from })}</span>
            </p>)}
          </div>}
          {!manager && <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm text-muted-foreground">{t("files.share_read_only", { role: roleLabel(data.folder.permission) })}</p>}
        </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
        <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t(manager ? "common.cancel" : "files.share_close")}</Button>
        {manager && <Button disabled={busy || !changed} onClick={() => void save()}>{busy && <Loader2 className="animate-spin" />}{t("files.share_save")}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function RoleSelect(props: { value: FolderRole; disabled?: boolean; onChange: (role: FolderRole) => void }) {
  return <Select value={props.value} items={ROLES.map((role) => ({ value: role, label: roleLabel(role) }))} onValueChange={(value) => { const role = roleOf(value); if (role) props.onChange(role); }}>
    <SelectTrigger size="sm" className="w-32 shrink-0" disabled={props.disabled}><SelectValue /></SelectTrigger>
    <SelectContent>{ROLES.map((role) => <SelectItem key={role} value={role}>{roleLabel(role)}</SelectItem>)}</SelectContent>
  </Select>;
}

function Person(props: { name: string; role: ReactNode; onRemove?: () => void }) {
  return <div className="flex min-h-10 items-center gap-3 rounded-lg px-2">
    <UserRound className="size-4 shrink-0 text-muted-foreground" />
    <span className="min-w-0 flex-1 truncate text-sm">{props.name}</span>
    {typeof props.role === "string" ? <span className="shrink-0 text-xs text-muted-foreground">{props.role}</span> : props.role}
    {props.onRemove && <Button variant="ghost" size="icon-sm" aria-label={t("files.share_remove")} onClick={props.onRemove}><X /></Button>}
  </div>;
}
