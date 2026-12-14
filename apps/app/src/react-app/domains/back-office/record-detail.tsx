import { useTimeEntryRemoval } from "./time-entry-removal";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "@legalwork/types/back-office";
import {
  Archive,
  CalendarDays,
  Home,
  History,
  LockKeyhole,
  Maximize2,
  Pencil,
  MoreVertical,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "twenty-ui/primitives/input";
import { RecordAvatar as Avatar } from "./record-colors";
import { Dropdown } from "twenty-ui/components/navigation";
import { Tabs } from "twenty-ui/primitives/navigation";
import { Tag } from "twenty-ui/primitives/data-display";
import { Popover } from "twenty-ui/primitives/surfaces";
import type {
  BackOfficeHistoryMode,
  BackOfficeObject,
  BackOfficeRecord,
  BackOfficeValue,
} from "@legalwork/types/back-office";
import { FieldIcon, ValueDisplay } from "./record-values";
import { CellEditor } from "./cell-editor";
import { DirectoryDialog, DirectoryEditorPopup, DirectoryMenu } from "./twenty-controls";
import { HistoryPanel } from "./history-panel";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { eraseFailure, eraseHint } from "./erase-texts";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";

export function RecordDetail({
  client,
  team,
  historyAccessKey, historyMode = "signed", children, nativeHistory, readOnlyFields, share, source,
  record,
  object,
  records,
  editable,
  finance,
  userId,
  focusName, onReviewLocal,
  width,
  onWidthChange,
  onClose,
  onSave,
  onOpen,
}: {
  client: LegalworkServerClient;
  team: boolean;
  historyAccessKey: string;
  /** How the record's type keeps its history (backOfficeHistoryMode): `versions` names the tab Version history and may offer Erase. */
  historyMode?: BackOfficeHistoryMode;
  children?: React.ReactNode;
  /** Share, with who sees the record, at the panel's foot. */
  share?: React.ReactNode;
  readOnlyFields?: readonly string[];
  /** A record from another system: the fields it fills are changed there, and it is never archived here. */
  source?: { system: string; fields: readonly string[] };
  nativeHistory?: React.ReactNode;
  record: BackOfficeRecord;
  object: BackOfficeObject;
  records: BackOfficeRecord[];
  editable: boolean;
  finance: boolean;
  userId: string;
  focusName?: boolean;
  onReviewLocal?: () => void;
  width: number;
  onWidthChange: (width: number) => void;
  onClose: () => void;
  onOpen: (record: BackOfficeRecord) => void;
  onSave: (
    record: BackOfficeRecord,
    values: Record<string, BackOfficeValue>,
    archived?: boolean,
  ) => Promise<void>;
}) {
  const locale = useLocale();
  const removal = useTimeEntryRemoval();
  const archive = async () => {
    if (record.objectId === "timeEntries" && !record.archivedAt &&
        !await removal.confirm([String(record.values.billingNarrative || record.values.name)])) return;
    try { await onSave(record, {}, !record.archivedAt); }
    catch (error) { setError(error instanceof Error ? error.message : t("back_office.save_failed")); }
  };
  const [edit, setEdit] = useState<{ field: string; base: BackOfficeRecord } | null>(null),
    [error, setError] = useState("");
  const [tab, setTab] = useState<"home" | "history">("home");
  // Erase (docs/back-office.md, "Erase"): offered when the server says this person may erase this item.
  const cache = useQueryClient();
  const [erasing, setErasing] = useState<"ask" | "busy" | null>(null);
  const erasable = useQuery({
    queryKey: ["back-office", client.baseUrl, "erase", team, record.id, record.revision],
    queryFn: async () => z.object({ erasable: z.boolean() }).parse(
      await client.backOffice(`/records/${encodeURIComponent(record.id)}/erase`, { team })).erasable,
    // A project's record goes with its project: never erased here.
    enabled: historyMode === "versions" && record.revision > 0 && record.ownerId === userId && !onReviewLocal && record.objectId !== "projects",
    retry: false,
  }).data === true;
  const archivable = !["projects", "notes", "reviews"].includes(record.objectId);
  const erase = async () => {
    setErasing("busy");
    setError("");
    try {
      await client.backOffice(`/records/${encodeURIComponent(record.id)}/erase`, { method: "POST", body: {}, team });
      await cache.invalidateQueries({ queryKey: ["back-office", client.baseUrl] });
      onClose();
    } catch (cause) {
      setError(eraseFailure(cause));
      setErasing(null);
    }
  };
  const cancelName = useRef(false);
  const [nameDraft, setNameDraft] = useState<{ base: BackOfficeRecord; text: string } | null>(null);
  const savingName = useRef(false);
  const name = nameDraft?.text ?? String(record.values.name);
  const saveName = async () => {
    if (!nameDraft || savingName.current) return;
    if (!nameDraft.text.trim() || nameDraft.text.trim() === nameDraft.base.values.name) {
      setNameDraft(null);
      return;
    }
    savingName.current = true;
    setError("");
    try {
      await onSave(nameDraft.base, { name: nameDraft.text.trim() });
      setNameDraft(current => current === nameDraft ? null : current);
    } catch (error) {
      setError(error instanceof Error ? error.message : t("back_office.value_failed"));
    } finally {
      savingName.current = false;
    }
  };
  const date = (value: string) =>
    new Date(value).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  return (
    <aside className="bo-detail" aria-label={t("back_office.record_details", { name: object.label })}>
      <div
        className="bo-detail-resize"
        role="separator"
        aria-label={t("back_office.resize_panel")}
        aria-orientation="vertical"
        onPointerDown={(event) => {
          const start = event.clientX;
          const target = event.currentTarget;
          target.setPointerCapture(event.pointerId);
          const move = (next: PointerEvent) =>
            onWidthChange(
              Math.max(360, Math.min(800, width + start - next.clientX)),
            );
          const end = () => {
            target.removeEventListener("pointermove", move);
            target.removeEventListener("pointerup", end);
          };
          target.addEventListener("pointermove", move);
          target.addEventListener("pointerup", end);
        }}
      />
      <div className="bo-detail-toolbar">
        <Avatar
          size="xs"
          name={String(record.values.name)}
          colorSeed={record.id}
        />
        <textarea
          className="bo-detail-name"
          rows={1}
          aria-label={t("back_office.record_name", { name: object.label })}
          placeholder={object.fields.find(field => field.id === "name")?.label}
          autoFocus={focusName}
          disabled={!editable || source?.fields.includes("name")}
          title={source?.fields.includes("name") ? t("back_office.external.change_there", { system: source.system }) : undefined}
          value={name}
          onFocus={(event) => {
            setNameDraft(current => current ?? { base: record, text: String(record.values.name) });
            if (focusName && name === t("back_office.untitled")) event.target.select();
          }}
          onChange={(event) => {
            const text = event.target.value;
            setNameDraft(current => ({ base: current?.base ?? record, text }));
          }}
          onBlur={() => {
            if (cancelName.current) {
              cancelName.current = false;
              return;
            }
            void saveName();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
            if (event.key === "Escape") {
              cancelName.current = true;
              setNameDraft(null);
              event.currentTarget.blur();
              if (record.revision === 0 && !name.trim()) onClose();
            }
          }}
        />
        {source && <Tag color="gray">{t("back_office.external.chip", { system: source.system })}</Tag>}
        {onReviewLocal && <Button size="sm" variant="ghost" onClick={onReviewLocal}>{t("back_office.team_sync")}</Button>}
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("back_office.expand_record")}
          onClick={() => onWidthChange(width === 800 ? 400 : 800)}
          startIcon={<Maximize2 size={14} />}
        />
        <Button
          size="sm"
          variant="ghost"
          aria-label={t("back_office.close_record")}
          onClick={onClose}
          startIcon={<X size={16} />}
        />
      </div>
      <Tabs.Root
        value={tab}
        onValueChange={(value) =>
          setTab(value === "history" ? "history" : "home")
        }
      >
        <Tabs.List className="bo-detail-tabs">
          <Tabs.Tab value="home" size="sm" startIcon={<Home size={14} />}>
            {t("back_office.history.home")}
          </Tabs.Tab>
          <Tabs.Tab
            value="history"
            size="sm"
            disabled={record.revision === 0 || !!onReviewLocal}
            startIcon={<History size={14} />}
          >
            {t(historyMode === "versions" ? "back_office.history.versions_tab" : "back_office.history.tab")}
          </Tabs.Tab>
          <Tabs.Indicator />
        </Tabs.List>
      </Tabs.Root>
      {tab === "history" ? (
        nativeHistory ?? <HistoryPanel
          client={client}
          team={team}
          target={{ type: "record", id: record.id }}
          revision={record.revision}
          accessKey={historyAccessKey}
          records={records}
          userId={userId}
          onOpen={onOpen}
        />
      ) : (
        <>
          <div className="bo-detail-fields">
            {record.revision === 0 && (
              <p className="bo-muted">
                {t("back_office.create.draft_hint")}
              </p>
            )}
            <div className="bo-property bo-system-property">
              <label>
                <CalendarDays size={13} />
                {t("back_office.creation_date")}
              </label>
              <span>{date(record.createdAt)}</span>
            </div>
            <div className="bo-property bo-system-property">
              <label>
                <CalendarDays size={13} />
                {t("back_office.last_update")}
              </label>
              <span>{date(record.updatedAt)}</span>
            </div>
            {object.fields
              .filter(
                (field) =>
                  field.id !== "name" &&
                  (field.visibility !== "finance" || finance),
              )
              .map((field) => {
                const fromSource = source?.fields.includes(field.id);
                const canEdit = editable && !fromSource && !readOnlyFields?.includes(field.id) && !(onReviewLocal && field.type === "file") && (field.visibility !== "private" || record.ownerId === userId);
                const value = record.values[field.id];
                const display = (
                  <ValueDisplay objectId={record.objectId} field={field} value={value} records={records} onOpen={onOpen} />
                );
                return <div className="bo-property" key={field.id}>
                  <label>
                    <FieldIcon field={field} />
                    {field.label}{record.revision === 0 && field.required ? " *" : ""}
                    {field.visibility === "private" && (
                      <LockKeyhole size={11} />
                    )}
                  </label>
                  <div className="bo-property-value">
                    {field.type === "linkList" && display}
                    {field.type === "linkList" && !canEdit ? null : field.type === "relation" && !canEdit ? display : <Popover.Root
                      open={canEdit && edit?.field === field.id}
                      onOpenChange={(open) => setEdit(open ? { field: field.id, base: record } : null)}
                    >
                      <Popover.Trigger
                        render={
                          <Button
                            size="sm"
                            variant="ghost"
                            fullWidth
                            disabled={!canEdit}
                            aria-label={t("projects.edit_value", { name: field.label })}
                          />
                        }
                      >
                        {field.type === "linkList" ? <Pencil size={13} /> : display}
                        {field.type !== "linkList" && (value === null || value === undefined || value === "") && (
                          <span className="bo-muted">{field.label}</span>
                        )}
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Positioner align="start" sideOffset={-28}>
                          <DirectoryEditorPopup
                            className="bo-editor-popup"
                            style={{
                              width:
                                field.type === "date"
                                  ? "max-content"
                                  : field.type === "select"
                                    ? 200
                                    : 260,
                            }}
                          >
                            {edit?.field === field.id && <CellEditor
                              multiline
                              record={edit.base}
                              field={field}
                              value={field.multiple || field.type === "multiselect" ? record.values[field.id] : edit.base.values[field.id]}
                              records={records}
                              onCancel={() => setEdit(null)}
                              onSave={(value, previous) => onSave(previous ? { ...record, values: { ...record.values, [field.id]: previous } } : edit.base, { [field.id]: value })}
                            />}
                          </DirectoryEditorPopup>
                        </Popover.Positioner>
                      </Popover.Portal>
                    </Popover.Root>}
                    {fromSource && source && <small className="bo-muted">{t("back_office.external.change_there", { system: source.system })}</small>}
                  </div>
                </div>
              })}
            {record.fieldPreviews?.map(field => (
              <div className="bo-property" key={field.id}>
                <span className="bo-read-only-field-label"><LockKeyhole size={13} aria-hidden="true" />{field.label}</span>
                <div className="bo-read-only-field">
                  {field.value !== null && <span>{field.value}</span>}
                  <small className="bo-muted">{t(field.value === null ? "back_office.field_preview_unavailable" : "back_office.field_preview_update")}</small>
                </div>
              </div>
            ))}
            {children}
          </div>
          {error && (
            <p className="bo-error" role="alert">
              {error}
            </p>
          )}
          <div className="bo-detail-bottom">
            <span className="bo-muted">
              {record.archivedAt ? t("project_browser.archived") : object.label}
            </span>
            {share}
            {/* A project's record is archived with its project, a note or review in its project, never here; the menu is shown when it holds an action. */}
            {(archivable || erasable) && <DirectoryMenu
              trigger={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("back_office.record_options")}
                  startIcon={<MoreVertical size={14} />}
                />
              }
            >
              {archivable && <Dropdown.ActionItem
                disabled={!editable || record.revision === 0 || Boolean(source)}
                startIcon={
                  record.archivedAt ? (
                    <RotateCcw size={14} />
                  ) : (
                    <Archive size={14} />
                  )
                }
                onClick={() => void archive()}
              >
                {record.archivedAt ? t("back_office.restore_record") : t("back_office.archive_record")}
              </Dropdown.ActionItem>}
              {erasable && <Dropdown.ActionItem startIcon={<Trash2 size={14} />} onClick={() => setErasing("ask")}>
                {t("back_office.erase.action")}
              </Dropdown.ActionItem>}
            </DirectoryMenu>}
          </div>
        </>
      )}
      {removal.dialog}
      {erasing && <DirectoryDialog title={t("back_office.erase.title", { name: String(record.values.name) })} onClose={() => erasing === "ask" && setErasing(null)}>
        <p>{eraseHint(record.objectId)}</p>
        <p>{t("back_office.erase.kept")}</p>
        <div className="bo-modal-footer">
          <Button size="sm" variant="ghost" autoFocus disabled={erasing === "busy"} onClick={() => setErasing(null)}>{t("common.cancel")}</Button>
          <Button size="sm" color="danger" variant="solid" disabled={erasing === "busy"} onClick={() => void erase()}>{t("back_office.erase.confirm")}</Button>
        </div>
      </DirectoryDialog>}
    </aside>
  );
}
