import { FolderFieldSchema, type FolderField } from "@legalwork/types/back-office";
import { Checkbox, Input } from "twenty-ui/primitives/input";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { useLegalStorage } from "../workspace/project-folder-picker";
import { folderFieldLabel } from "./labels";
import { DirectorySelect } from "./twenty-controls";

// Keep field edits separate from the creation rules on the object's Settings tab.
export const folderOptions = FolderFieldSchema.pick({
  visibility: true, storageId: true, root: true, pattern: true, multiple: true,
});
type Options = ReturnType<typeof folderOptions.parse>;

export function FolderFieldOptions({ client, value, disabled, onChange }: {
  client: LegalworkServerClient;
  value: Options;
  disabled: boolean;
  onChange: (value: Options) => void;
}) {
  const { roots } = useLegalStorage(client, null);
  const storage = roots
    .filter(root => root.kind !== "disk" && root.kind !== "linked")
    .map(root => ({ value: root.id, label: root.name, disabled: !root.writable }));
  if (!storage.some(item => item.value === "firm"))
    storage.unshift({ value: "firm", label: "LegalStorage", disabled: false });
  if (!storage.some(item => item.value === value.storageId))
    storage.push({ value: value.storageId, label: t("filing.unavailable"), disabled: true });
  return (
    <>
      <label>
        {t("filing.privacy")}
        <DirectorySelect
          label={t("filing.privacy")}
          value={value.visibility}
          disabled={disabled}
          options={[
            { value: "private", label: t("filing.private") },
            { value: "inherited", label: t("filing.inherited") },
          ]}
          onChange={visibility => onChange({ ...value, visibility: FolderFieldSchema.shape.visibility.parse(visibility) })}
        />
      </label>
      <label>
        {t("filing.storage")}
        <DirectorySelect
          label={t("filing.storage")}
          value={value.storageId}
          disabled={disabled}
          options={storage}
          onChange={storageId => {
            if (storageId !== value.storageId) onChange({ ...value, storageId, root: "" });
          }}
        />
      </label>
      <label>
        {t("filing.root")}
        <Input
          aria-label={t("filing.root")}
          value={value.root}
          maxLength={2048}
          disabled={disabled}
          onChange={event => onChange({ ...value, root: event.target.value })}
        />
      </label>
      <label>
        {t("filing.pattern")}
        <Input
          aria-label={t("filing.pattern")}
          required
          maxLength={500}
          value={value.pattern}
          disabled={disabled}
          onChange={event => onChange({ ...value, pattern: event.target.value })}
        />
        <span className="bo-muted">{t("filing.template")}</span>
      </label>
      <label className="bo-checkbox-label">
        <Checkbox size="sm" checked={value.multiple} disabled={disabled}
          onCheckedChange={multiple => onChange({ ...value, multiple })} />
        {t("filing.multiple")}
      </label>
      <p className="bo-muted">{t("filing.defaults")}</p>
    </>
  );
}

export type FilingChange = Partial<Pick<FolderField, "automatic" | "layout" | "requireClient" | "requireMatter">>;

export function FolderCreationSettings({ objectId, fields, disabled, onChange }: {
  objectId: string;
  fields: FolderField[];
  disabled: boolean;
  onChange: (id: string, change: FilingChange) => void;
}) {
  const main = fields[0];
  if (!main) return null;
  return (
    <fieldset className="bo-form">
      <legend className="mb-2">{t("filing.creation")}</legend>
      {objectId === "matters" && (
        <label>
          {t("filing.layout")}
          <DirectorySelect
            label={t("filing.layout")}
            value={main.layout}
            disabled={disabled}
            onChange={layout => onChange(main.id, { layout: FolderFieldSchema.shape.layout.parse(layout) })}
            options={[
              { value: "client-matter", label: t("filing.cm") },
              { value: "matter-client", label: t("filing.mc") },
              { value: "project-client-matter", label: t("filing.pcm") },
              { value: "separate", label: t("filing.separate") },
            ]}
          />
        </label>
      )}
      {fields.map(field => (
        <label key={field.id} className="bo-checkbox-label">
          <Checkbox size="sm" checked={field.automatic} disabled={disabled}
            onCheckedChange={automatic => onChange(field.id, { automatic })} />
          {fields.length === 1 ? t("filing.auto") : t("filing.auto_named", { field: folderFieldLabel(field) })}
        </label>
      ))}
      {objectId === "matters" && (
        <label className="bo-checkbox-label">
          <Checkbox size="sm" checked={main.requireClient} disabled={disabled}
            onCheckedChange={requireClient => onChange(main.id, { requireClient })} />
          {t("filing.require_client")}
        </label>
      )}
      {objectId === "projects" && (
        <label className="bo-checkbox-label">
          <Checkbox size="sm" checked={main.requireMatter} disabled={disabled}
            onCheckedChange={requireMatter => onChange(main.id, { requireMatter })} />
          {t("filing.require_matter")}
        </label>
      )}
    </fieldset>
  );
}
