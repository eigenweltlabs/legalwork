import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Check, ChevronDown, UserPlus, UserRound, Users } from "lucide-react";
import {
  z,
  BackOfficeAccessEntrySchema,
  BackOfficeAccessRoleSchema,
  BackOfficeProjectScopeSchema,
  backOfficeSharing,
  type BackOfficeAccessEntry,
  type BackOfficeAccessRole,
  type BackOfficeAccessRule,
  type BackOfficeModel,
  type BackOfficeObject,
  type BackOfficeProjectScope,
  type BackOfficeRecord,
  type BackOfficeSharing,
} from "@legalwork/types/back-office";
import type { LegalworkServerClient, LegalworkTaskMember } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, useDialogPage } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { currentLocale, t } from "@/i18n";
import { initialsOf, OptionText } from "../tasks/task-glyphs";
import { useOrgPolicyStore } from "../connections/org-policy";
import { displayBackOfficeField, displayBackOfficeObject } from "./labels";
import { useRecordFolderSharing } from "./record-folder-sharing";
import { useProjectWorkspace } from "./record-projects";
import { PageSection } from "../workspace/details-row";
import { ProjectContentSwitches } from "../workspace/project-sync";
import { useProjectSyncStore } from "../workspace/project-sync-store";

/**
 * Who sees a record (docs/back-office.md, "Access"): one Share dialog for every
 * record, whose people part the project Share dialog uses too. The firm decides;
 * this shows what it says and passes changes on.
 */

const named = z.object({ name: z.string().nullable() });
const followSchema = z.object({ fieldId: z.string(), objectId: z.string().optional() });
export const RecordSharingSchema = z.object({
  recordId: z.string(),
  objectId: z.string(),
  revision: z.number(),
  role: BackOfficeAccessRoleSchema,
  canShare: z.boolean(),
  owner: z.object({ id: z.string(), name: z.string().nullable() }),
  entries: z.array(z.intersection(BackOfficeAccessEntrySchema, named)),
  follows: z.boolean(),
  follow: followSchema.nullable(),
  followers: z.array(z.intersection(BackOfficeAccessEntrySchema, named.extend({ through: z.array(z.string()) }))),
  followed: z.array(z.object({ id: z.string(), objectId: z.string(), name: z.string() })).default([]),
  /** A project's: what is shared with its people besides itself; null until set. */
  scope: BackOfficeProjectScopeSchema.nullable().default(null),
});
export type RecordSharing = z.infer<typeof RecordSharingSchema>;
type Follower = RecordSharing["followers"][number];

const ROLES: BackOfficeAccessRole[] = ["view", "edit", "manage"];
export const roleLabel = (role: BackOfficeAccessRole) => role === "view" ? t("sharing.role_view")
  : role === "edit" ? t("sharing.role_edit") : t("sharing.role_manage");

/** An entry as stored, without what the screens add to it. */
export function plainEntry(entry: BackOfficeAccessEntry): BackOfficeAccessEntry {
  return entry.kind === "firm" ? { kind: "firm", role: entry.role } : { kind: entry.kind, id: entry.id, role: entry.role };
}

export function sameSharing(a: BackOfficeSharing, b: BackOfficeSharing) {
  const text = (sharing: BackOfficeSharing) => JSON.stringify([sharing.follows, sharing.entries.map(entry => JSON.stringify(plainEntry(entry))).sort()]);
  return text(a) === text(b);
}

/** Whether `viewer` has the record through its owner or its own entries (following aside). */
function direct(sharing: BackOfficeSharing, ownerId: string | null, viewerId: string | null) {
  return viewerId !== null && (viewerId === ownerId || sharing.entries.some(entry => entry.kind === "firm" || (entry.kind === "user" && entry.id === viewerId)));
}

/** Saving this takes the viewer's own access away: asked once before saving. */
export function removesViewer(before: BackOfficeSharing, after: BackOfficeSharing, ownerId: string | null, viewerId: string | null) {
  return direct(before, ownerId, viewerId) && !direct(after, ownerId, viewerId);
}

/** A label inside a sentence: lower case in English, as it is in German. */
export function inSentence(label: string) {
  return currentLocale() === "en" ? label.toLocaleLowerCase("en") : label;
}

/** The relations a record of this type can follow, each named for people: its own relation fields, and other types' that name it. */
export function followOptions(model: Pick<BackOfficeModel, "objects">, objectId: string) {
  const objects = model.objects.filter(object => !object.archived);
  const self = objects.find(object => object.id === objectId);
  if (!self) return [];
  const targets = new Set(objects.map(object => object.id));
  const own = self.fields.filter(field => field.type === "relation" && field.target && targets.has(field.target))
    .map(field => ({ follow: { fieldId: field.id }, label: t("back_office.access.relation_own", { field: inSentence(displayBackOfficeField(field, self.id).label) }) }));
  const linking = objects.filter(object => object.id !== objectId).flatMap(object => {
    const fields = object.fields.filter(field => field.type === "relation" && field.target === objectId);
    const shown = displayBackOfficeObject(object), mine = displayBackOfficeObject(self);
    return fields.map(field => ({
      follow: { objectId: object.id, fieldId: field.id },
      label: t(fields.length > 1 ? "back_office.access.relation_linking_field" : "back_office.access.relation_linking", {
        objects: inSentence(shown.plural), object: inSentence(mine.label), field: displayBackOfficeField(field, object.id).label,
      }),
    }));
  });
  return [...own, ...linking];
}
export const followKey = (follow: { fieldId: string; objectId?: string }) => `${follow.objectId ?? ""}:${follow.fieldId}`;
export function followLabel(model: Pick<BackOfficeModel, "objects"> | undefined, objectId: string, follow: { fieldId: string; objectId?: string }) {
  return (model && followOptions(model, objectId).find(option => followKey(option.follow) === followKey(follow))?.label) ??
    t("back_office.access.relation_unknown");
}

/** Next to Share: who sees the record, from what this computer holds of it. */
export function sharingHint(record: Pick<BackOfficeRecord, "access" | "members" | "sharing" | "ownerId">, userId: string) {
  const sharing = backOfficeSharing(record);
  if (sharing.entries.some(entry => entry.kind === "firm")) return t("sharing.hint_firm");
  const count = new Set([record.ownerId, ...sharing.entries.flatMap(entry => entry.kind === "user" ? [entry.id] : [])]).size;
  if (sharing.follows) return t("sharing.hint_people_linked", { count });
  return count === 1 && record.ownerId === userId ? t("sharing.hint_only_you") : t("sharing.hint_people", { count });
}

function memberName(member: LegalworkTaskMember) {
  return member.name?.trim() || member.email?.trim() || member.userId;
}

function Mark(props: { children: ReactNode; className?: string }) {
  return (
    <span aria-hidden className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/10 text-xs font-semibold text-foreground/80 [&_svg]:size-4", props.className)}>
      {props.children}
    </span>
  );
}

/** `compact`: a row of a side panel page, with the person's icon and their email on hover. */
function Row(props: { mark: ReactNode; icon?: ReactNode; name: string; detail?: string | null; trailing?: ReactNode; compact?: boolean }) {
  if (props.compact) return (
    <li className="flex h-8 min-w-0 items-center gap-2.5 rounded-md px-2 text-[13px]" title={props.detail ?? undefined}>
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">{props.icon ?? <UserRound />}</span>
      <span className="min-w-0 flex-1 truncate">{props.name}</span>
      {props.trailing}
    </li>
  );
  return (
    <li className="flex min-h-14 items-center gap-3 px-4 py-2.5">
      <Mark>{props.mark}</Mark>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">{props.name}</span>
        {props.detail ? <span className="truncate text-xs text-muted-foreground">{props.detail}</span> : null}
      </span>
      {props.trailing}
    </li>
  );
}

/** A person's or the firm's role: a menu with the three roles and Remove, or the role as text when it can't be changed. */
function RoleControl(props: { name: string; role: BackOfficeAccessRole; disabled?: boolean; compact?: boolean; onRole?: (role: BackOfficeAccessRole) => void; onRemove?: () => void }) {
  if (!props.onRole) return <span className="shrink-0 text-xs text-muted-foreground">{roleLabel(props.role)}</span>;
  const { onRole } = props;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={props.disabled} aria-label={t("sharing.role_of", { name: props.name })}
        render={<Button variant="ghost" size={props.compact ? "xs" : "sm"} className="shrink-0 gap-1 text-xs font-normal text-muted-foreground" />}>
        {roleLabel(props.role)}<ChevronDown className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        {ROLES.map(role => (
          <DropdownMenuItem key={role} onClick={() => onRole(role)}>
            <span className="flex-1">{roleLabel(role)}</span>{role === props.role ? <Check /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={props.onRemove}>{t("sharing.remove")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Who has a record or a project: add people (or the whole firm) at the top,
 * each with a role on their row; the owner always manages. Group entries are
 * kept as they are. Without `onChange`, the same list read-only.
 */
export function SharingPeople(props: {
  members: LegalworkTaskMember[];
  ownerId: string | null;
  viewerId: string | null;
  sharing: BackOfficeSharing;
  /** Names known besides the members (a People record's), by user id. */
  names?: ReadonlyMap<string, string>;
  onChange?: (sharing: BackOfficeSharing) => void;
  disabled?: boolean;
  /** The relation the record can follow, named, and who has it that way. */
  follow?: { label: string; followers: Follower[]; recordName: (id: string) => string } | null;
}) {
  const { sharing, onChange } = props;
  const nameOf = (id: string | null) => {
    const member = props.members.find(entry => entry.userId === id);
    const name = member ? memberName(member) : (id && props.names?.get(id)) || t("project_sync.owner_unknown");
    return id !== null && id === props.viewerId ? t("project_sync.you", { name }) : name;
  };
  const emailOf = (id: string) => props.members.find(entry => entry.userId === id)?.email;
  const firm = sharing.entries.find(entry => entry.kind === "firm");
  const people = sharing.entries.flatMap(entry => entry.kind === "user" && entry.id !== props.ownerId ? [entry] : []);
  const addable = props.members.filter(member => member.userId !== props.ownerId && !people.some(entry => entry.id === member.userId));
  const change = (entries: BackOfficeAccessEntry[]) => onChange?.({ ...sharing, entries });
  const setRole = (key: string, role: BackOfficeAccessRole) => change(sharing.entries.map(entry => (entry.kind === "firm" ? "firm" : entry.id) === key ? { ...entry, role } : entry));
  const remove = (key: string) => change(sharing.entries.filter(entry => (entry.kind === "firm" ? "firm" : entry.id) !== key));
  const editable = onChange !== undefined;
  const list = new Intl.ListFormat(currentLocale(), { type: "conjunction" });
  // As a page of the project details sidebar: rows like the sidebar's, Add people last.
  const compact = useDialogPage();
  const addPeople = editable ? (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={props.disabled || (firm !== undefined && addable.length === 0)}
        render={compact
          ? <button type="button" className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-[13px] hover:bg-muted disabled:opacity-60 [&>svg]:shrink-0 [&>svg]:text-muted-foreground" />
          : <Button variant="outline" className="h-11 w-full justify-start gap-2.5 rounded-xl px-4 font-normal text-muted-foreground shadow-none" />}>
        <UserPlus className={compact ? "size-4" : undefined} />
        <span className="flex-1 text-start">{t("project_sync.add_people")}</span>
        <ChevronDown className={compact ? "size-3.5" : undefined} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-72 w-(--anchor-width) overflow-y-auto">
        {!firm ? (
          <>
            <DropdownMenuItem onClick={() => change([{ kind: "firm", role: "edit" }, ...sharing.entries])}>
              <Mark className="size-6 [&>svg]:size-3.5"><Building2 /></Mark>
              <OptionText primary={t("project_sync.access_org")} detail={t("project_sync.access_org_hint")} />
            </DropdownMenuItem>
            {addable.length > 0 ? <DropdownMenuSeparator /> : null}
          </>
        ) : null}
        {addable.map(member => (
          <DropdownMenuItem key={member.userId} onClick={() => change([...sharing.entries, { kind: "user", id: member.userId, role: "edit" }])}>
            <Mark className="size-6 text-[10px]">{initialsOf(memberName(member))}</Mark>
            <OptionText primary={memberName(member)} detail={member.email ?? undefined} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
  const rows = (
    <ul className={compact ? "flex flex-col gap-0.5" : "divide-y divide-border rounded-xl border border-border"}>
      <Row compact={compact} mark={initialsOf(nameOf(props.ownerId))} name={nameOf(props.ownerId)} detail={props.ownerId ? emailOf(props.ownerId) : null}
        trailing={<span className="shrink-0 text-xs text-muted-foreground">{t("project_sync.owner")}</span>} />
      {firm ? (
        <Row compact={compact} mark={<Building2 />} icon={<Building2 />} name={t("project_sync.access_org")}
          trailing={<RoleControl compact={compact} name={t("project_sync.access_org")} role={firm.role} disabled={props.disabled}
            onRole={editable ? role => setRole("firm", role) : undefined} onRemove={() => remove("firm")} />} />
      ) : null}
      {people.map(entry => (
        <Row compact={compact} key={entry.id} mark={initialsOf(nameOf(entry.id))} name={nameOf(entry.id)} detail={emailOf(entry.id)}
          trailing={<RoleControl compact={compact} name={nameOf(entry.id)} role={entry.role} disabled={props.disabled}
            onRole={editable ? role => setRole(entry.id, role) : undefined} onRemove={() => remove(entry.id)} />} />
      ))}
      {compact && addPeople ? <li>{addPeople}</li> : null}
    </ul>
  );
  const follow = props.follow ? (
    <section className={compact ? "flex flex-col gap-0.5" : "space-y-2"}>
      <label className={compact ? "flex min-h-8 items-start gap-2.5 px-2 py-1.5 text-[13px]" : "flex items-start gap-3 text-sm"}>
        <Checkbox className="mt-0.5" checked={sharing.follows} disabled={!editable || props.disabled}
          onCheckedChange={checked => onChange?.({ ...sharing, follows: checked })} />
        <span>{t("sharing.follow", { relation: props.follow.label })}</span>
      </label>
      {sharing.follows && props.follow.followers.length ? (
        <ul className={compact ? "flex flex-col gap-0.5" : "divide-y divide-border rounded-xl border border-border"}>
          {props.follow.followers.map(follower => {
            const name = follower.kind === "firm" ? t("project_sync.access_org") : follower.kind === "group" ? t("sharing.group") : nameOf(follower.id);
            const icon = follower.kind === "firm" ? <Building2 /> : follower.kind === "group" ? <Users /> : undefined;
            return (
              <Row compact={compact} key={follower.kind === "firm" ? "firm" : follower.id} mark={icon ?? initialsOf(name)} icon={icon} name={name}
                detail={t("sharing.through", { records: list.format(follower.through.map(id => props.follow?.recordName(id) ?? id)) })}
                trailing={<span className="shrink-0 text-xs text-muted-foreground">{roleLabel(follower.role)}</span>} />
            );
          })}
        </ul>
      ) : null}
    </section>
  ) : null;
  if (compact) return (
    <PageSection title={t("project_sync.people")}>
      {rows}
      {follow}
    </PageSection>
  );
  return (
    <>
      {addPeople}
      <section>
        <h3 className="mb-2 text-sm font-medium">{t("project_sync.people")}</h3>
        {rows}
      </section>
      {follow}
    </>
  );
}

/** The one line where nothing can be shared: without an account (`local`), with the firm's sync off, or without a subscription. */
export function useSharingUnavailable(team: boolean) {
  const sync = useOrgPolicyStore(state => state.view?.recordSync?.backOffice ?? "on");
  if (team) return null;
  return sync === "off" ? t("back_office.sync_off") : sync === "unsubscribed" ? t("back_office.needs_subscription") : t("sharing.sign_in");
}

export function useFirmMembers(client: LegalworkServerClient, enabled: boolean) {
  return useQuery({
    queryKey: ["back-office-members", client.baseUrl],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => z.object({ members: z.array(z.object({ userId: z.string(), name: z.string().nullable(), email: z.string().nullable(), role: z.string() })) })
      .parse(await client.backOffice("/members", { team: true })).members,
  });
}

export function useRecordSharing(client: LegalworkServerClient, id: string | null, revision: number) {
  return useQuery({
    queryKey: ["back-office-sharing", client.baseUrl, id, revision],
    enabled: id !== null,
    retry: false,
    queryFn: async () => RecordSharingSchema.parse(await client.backOffice(`/records/${encodeURIComponent(id ?? "")}/sharing`, { team: true })),
  });
}

/** A project's people and, when it changes, what is shared (`scope`), as one change. */
export async function saveRecordSharing(client: LegalworkServerClient, sharing: RecordSharing, next: BackOfficeSharing) {
  return RecordSharingSchema.parse(await client.backOffice(`/records/${encodeURIComponent(sharing.recordId)}/sharing`, {
    method: "PUT", team: true, body: { revision: sharing.revision, sharing: { entries: next.entries.map(plainEntry), follows: next.follows, ...(next.scope ? { scope: next.scope } : {}) } },
  }));
}

/** What a project shares until someone chooses: everything but recordings, its folders each by their own switch. */
const NEW_PROJECT_SCOPE: BackOfficeProjectScope = { documents: false, notes: true, reviews: true, tasks: true, calendar: true, recordings: false, metadata: true };

/** Names for the people of a sharing answer, from People where this computer holds them. */
export function sharingNames(sharing: RecordSharing | undefined) {
  const names = new Map<string, string>();
  if (sharing?.owner.name) names.set(sharing.owner.id, sharing.owner.name);
  for (const entry of [...sharing?.entries ?? [], ...sharing?.followers ?? []]) if (entry.kind !== "firm" && entry.name) names.set(entry.id, entry.name);
  return names;
}

type RecordShareProps = {
  client: LegalworkServerClient; team: boolean; record: BackOfficeRecord; object: BackOfficeObject; model: BackOfficeModel; userId: string;
  directoryId?: string; foldersOnly?: boolean; localCopy?: boolean;
};

/** The Share action in a record's panel, with who sees the record beside it. A project on this computer opens its own Share dialog: one for both. */
export function RecordShareButton(props: RecordShareProps) {
  const [open, setOpen] = useState(false);
  const project = props.object.id === "projects" && props.team && !props.foldersOnly;
  const workspaceId = useProjectWorkspace(props.client, project ? props.record.id : null).data;
  return (
    <span className="bo-record-share">
      {props.team && !props.foldersOnly ? <span className="bo-muted">{sharingHint(props.record, props.userId)}</span> : null}
      <Button variant="ghost" size="sm" className="gap-1.5 text-xs" aria-haspopup="dialog"
        onClick={() => workspaceId ? useProjectSyncStore.getState().share({ workspaceId, name: String(props.record.values.name ?? "") }) : setOpen(true)}>
        <UserPlus />{t("project_sync.share")}
      </Button>
      {open ? <RecordShareDialog {...props} onClose={() => setOpen(false)} /> : null}
    </span>
  );
}

function RecordShareDialog(props: RecordShareProps & { onClose: () => void }) {
  const cache = useQueryClient();
  const sharingUnavailable = useSharingUnavailable(props.team);
  const unavailable = props.foldersOnly ? null : sharingUnavailable;
  const sharing = useRecordSharing(props.client, unavailable || props.foldersOnly ? null : props.record.id, props.record.revision);
  const members = useFirmMembers(props.client, !unavailable && !props.foldersOnly);
  const [draft, setDraft] = useState<BackOfficeSharing | null>(null);
  const [scopeDraft, setScopeDraft] = useState<BackOfficeProjectScope | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = sharing.data;
  const base: BackOfficeSharing | null = data ? { entries: data.entries.map(plainEntry), follows: data.follows } : null;
  const current = draft ?? base;
  // A project not on this computer: what is shared, as its own Share dialog has it (ProjectContentSwitches).
  const scope = data && props.object.id === "projects" ? scopeDraft ?? data.scope ?? NEW_PROJECT_SCOPE : null;
  const folders = useRecordFolderSharing({
    client: props.client, userId: props.userId, object: props.object, recordId: props.record.id, busy, localCopy: props.localCopy,
    directoryId: !unavailable && props.model.templateVersion >= 14 && !props.record.archivedAt ? props.directoryId : undefined,
    content: data && scope && !props.foldersOnly ? <ProjectContentSwitches scope={scope} folders canChange={data.canShare} disabled={busy}
      onChange={next => setScopeDraft({ ...next, calendar: next.calendar !== false })} /> : undefined,
  });
  const peopleChanged = Boolean(draft && base && !sameSharing(draft, base));
  const scopeChanged = scopeDraft !== null && JSON.stringify(scopeDraft) !== JSON.stringify(data?.scope ?? NEW_PROJECT_SCOPE);
  const dirty = peopleChanged || scopeChanged || folders.dirty;
  const name = String(props.record.values.name ?? "");
  const records = new Map(data?.followed.map(record => [record.id, record.name]) ?? []);
  const save = async () => {
    if (busy || !dirty || (!props.foldersOnly && !data)) return;
    if (!confirming && data && base && draft && removesViewer(base, draft, data.owner.id, props.userId)) { setConfirming(true); return; }
    setBusy(true);
    setError(null);
    try {
      await folders.save(async () => {
        if ((!peopleChanged && !scopeChanged) || !data || !current) return;
        const saved = await saveRecordSharing(props.client, data, { ...current, ...(scopeChanged && scope ? { scope } : {}) });
        cache.setQueryData(["back-office-sharing", props.client.baseUrl, data.recordId, props.record.revision], saved);
        setDraft(null);
        setScopeDraft(null);
        await cache.invalidateQueries({ queryKey: ["back-office", props.client.baseUrl] });
      });
      props.onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("back_office.save_failed"));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={open => !open && !busy && props.onClose()}>
      <DialogContent className="max-h-[90vh] gap-6 overflow-y-auto rounded-3xl p-7 sm:max-w-lg sm:p-8 [&>*]:min-w-0" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="text-2xl font-semibold tracking-tight">{t("project_sync.share_title", { name })}</DialogTitle>
          <DialogDescription>{props.foldersOnly ? t(props.localCopy || !props.team ? "filing.local_share_hint" : "filing.share_hint") : t("sharing.description", { object: inSentence(props.object.label) })}</DialogDescription>
        </DialogHeader>
        {props.foldersOnly && sharingUnavailable && <p className="bo-muted">{sharingUnavailable}</p>}
        {unavailable ? (
          <p className="rounded-xl bg-muted px-4 py-3 text-sm">{unavailable}</p>
        ) : props.foldersOnly ? folders.section : !data || !current ? (
          <p className="text-sm text-muted-foreground">{sharing.isError ? t("sharing.failed") : t("projects.loading")}</p>
        ) : (
          <>
            {!data.canShare ? <p className="rounded-xl bg-muted px-4 py-3 text-sm">{t("sharing.read_only", { owner: (members.data?.find(member => member.userId === data.owner.id)?.name) || data.owner.name || t("project_sync.owner_unknown") })}</p> : null}
            <SharingPeople members={members.data ?? []} ownerId={data.owner.id} viewerId={props.userId} sharing={current} names={sharingNames(data)}
              onChange={data.canShare ? next => { setDraft(next); setConfirming(false); } : undefined} disabled={busy}
              follow={data.follow ? { label: followLabel(props.model, props.record.objectId, data.follow), followers: data.followers, recordName: id => records.get(id) || t("sharing.restricted") } : null} />
            {folders.section}
          </>
        )}
        {confirming ? <p role="alert" className="rounded-xl bg-muted px-4 py-3 text-sm">{t("sharing.leave_confirm")}</p> : null}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="mx-0 mb-0 gap-3 border-0 bg-transparent p-0">
          {dirty ? <Button variant="ghost" disabled={busy} onClick={props.onClose}>{t("common.cancel")}</Button> : null}
          {dirty || busy ? <Button disabled={busy} onClick={() => void save()}>{t(confirming ? "sharing.leave_save" : "common.save")}</Button>
            : <Button onClick={props.onClose}>{t("project_sync.done")}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A type's rule in words, for whoever cannot change it. */
export function ruleText(rule: BackOfficeAccessRule, model: Pick<BackOfficeModel, "objects">, objectId: string) {
  if (rule.newRecords !== "linked") return t(rule.newRecords === "everyone" ? "back_office.access.everyone" : "back_office.access.creator");
  return rule.follow ? `${t("back_office.access.linked")}: ${followLabel(model, objectId, rule.follow)}` : t("back_office.access.linked");
}
