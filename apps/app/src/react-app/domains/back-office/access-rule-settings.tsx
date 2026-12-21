import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Radio, RadioGroup } from "twenty-ui/primitives/input";
import { Switch } from "@/components/ui/switch";
import {
  z,
  BackOfficeAccessRuleSchema,
  BackOfficeAccessRuleApplyResultSchema,
  type BackOfficeAccessRule,
  type BackOfficeModel,
  type BackOfficeObject,
} from "@legalwork/types/back-office";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { DirectoryDialog, DirectorySelect } from "./twenty-controls";
import { displayBackOfficeObject } from "./labels";
import { followKey, followOptions, inSentence, ruleText } from "./record-sharing";

const RuleStateSchema = z.object({ objectId: z.string(), revision: z.number(), rule: BackOfficeAccessRuleSchema, explicit: z.boolean(), canChange: z.boolean(), createProjects: z.boolean().optional() });
type ApplyResult = z.infer<typeof BackOfficeAccessRuleApplyResultSchema>;
const CHOICES: BackOfficeAccessRule["newRecords"][] = ["everyone", "creator", "linked"];
const choiceLabel = (choice: BackOfficeAccessRule["newRecords"]) => choice === "everyone" ? t("back_office.access.everyone")
  : choice === "creator" ? t("back_office.access.creator") : t("back_office.access.linked");

function failure(error: unknown) {
  if (error instanceof LegalworkServerError && error.code === "back_office_access_rule_unavailable") return t("back_office.access.update_needed");
  return error instanceof Error ? error.message : t("back_office.model_failed");
}

/**
 * A type's rule in its Settings: who sees a new record of it. Changing it
 * changes new records only; Apply to existing changes the others, after a count.
 * Only who may change it (a firm admin; anyone in `local`) gets the controls.
 */
export function AccessRuleSettings({ client, team, model, object, onChanged }: {
  client: LegalworkServerClient; team: boolean; model: BackOfficeModel; object: BackOfficeObject; onChanged: () => Promise<void>;
}) {
  const cache = useQueryClient();
  const key = ["back-office-access-rule", client.baseUrl, team, object.id, model.revision];
  const state = useQuery({
    queryKey: key,
    retry: false,
    queryFn: async () => RuleStateSchema.parse(await client.backOffice(`/objects/${encodeURIComponent(object.id)}/access-rule`, { team })),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [applying, setApplying] = useState<{ preview: ApplyResult | null; error: string; busy: boolean } | null>(null);
  // "The people of a linked record" picked, its record not chosen yet: nothing is saved until it is.
  const [choosingLink, setChoosingLink] = useState(false);
  const [applied, setApplied] = useState<number | null>(null);
  const shown = displayBackOfficeObject(object);
  const plural = inSentence(shown.plural);
  const options = followOptions(model, object.id);
  const data = state.data;
  if (!data) return state.isError ? <p className="bo-muted">{failure(state.error)}</p> : null;
  const rule = data.rule;

  const change = async (next: { rule: BackOfficeAccessRule } | { createProjects: boolean }) => {
    setSaving(true);
    setError("");
    setApplied(null);
    try {
      cache.setQueryData(key, RuleStateSchema.parse(await client.backOffice(`/objects/${encodeURIComponent(object.id)}/access-rule`, {
        method: "PUT", team, body: { revision: data.revision, ...next },
      })));
      if ("rule" in next) setChoosingLink(false);
      await onChanged();
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setSaving(false);
    }
  };
  const shownChoice = choosingLink ? "linked" : rule.newRecords;
  const choose = (choice: string) => {
    const newRecords = CHOICES.find(item => item === choice);
    if (!newRecords) return;
    setApplied(null);
    if (newRecords === "linked") { if (rule.newRecords !== "linked") setChoosingLink(true); return; }
    setChoosingLink(false);
    if (newRecords !== rule.newRecords) void change({ rule: { newRecords, ...(rule.follow ? { follow: rule.follow } : {}) } });
  };
  const apply = async (confirmed: boolean) => {
    setApplying(current => ({ preview: current?.preview ?? null, error: "", busy: true }));
    try {
      const result = BackOfficeAccessRuleApplyResultSchema.parse(await client.backOffice(`/objects/${encodeURIComponent(object.id)}/access-rule/apply`, {
        method: "POST", team, body: { apply: confirmed },
      }));
      if (confirmed) {
        setApplying(null);
        setApplied(result.changed);
        await onChanged();
      } else setApplying({ preview: result, error: "", busy: false });
    } catch (cause) {
      setApplying(current => ({ preview: current?.preview ?? null, error: failure(cause), busy: false }));
    }
  };

  return (
    <fieldset className="space-y-2">
      <legend>{t("back_office.access.title", { plural })}</legend>
      {data.canChange ? (
        <>
          <RadioGroup value={shownChoice} onValueChange={choose} disabled={saving} aria-label={t("back_office.access.title", { plural })}>
            {CHOICES.map(choice => (
              <label key={choice} className="flex items-center gap-2">
                <Radio value={choice} disabled={choice === "linked" && !options.length} />
                {choiceLabel(choice)}
              </label>
            ))}
          </RadioGroup>
          {shownChoice === "linked" && options.length ? (
            <DirectorySelect label={t("back_office.access.relation")} disabled={saving} placeholder={t("back_office.access.relation_choose")}
              value={!choosingLink && rule.follow ? followKey(rule.follow) : ""}
              options={options.map(option => ({ value: followKey(option.follow), label: option.label }))}
              onChange={value => {
                const follow = options.find(option => followKey(option.follow) === value)?.follow;
                if (follow) void change({ rule: { newRecords: "linked", follow } });
              }} />
          ) : null}
          <p className="bo-muted">{t("back_office.access.new_only", { plural })}</p>
          <div>
            <Button size="sm" type="button" disabled={saving || choosingLink} onClick={() => { setApplied(null); setApplying({ preview: null, error: "", busy: true }); void apply(false); }}>
              {t("back_office.access.apply")}
            </Button>
          </div>
          {applied !== null ? <p className="bo-muted" role="status">
            {t("back_office.access.applied", { count: applied, name: inSentence(applied === 1 ? shown.label : shown.plural) })}
          </p> : null}
        </>
      ) : (
        <>
          <p>{ruleText(rule, model, object.id)}</p>
          <p className="bo-muted">{t("back_office.access.admin_decides")}</p>
        </>
      )}
      {data.createProjects !== undefined ? (
        // Matters only: a project record with every new matter (docs/back-office.md, "Automatic projects").
        <div className="space-y-1 pt-2">
          <label className="flex items-center justify-between gap-3">
            <span>{t("back_office.access.create_projects")}</span>
            <Switch aria-label={t("back_office.access.create_projects")} checked={data.createProjects} disabled={saving || !data.canChange}
              onCheckedChange={createProjects => void change({ createProjects })} />
          </label>
          <p className="bo-muted">{t(data.canChange ? "back_office.access.create_projects_hint" : "back_office.access.create_projects_admin")}</p>
        </div>
      ) : null}
      {error ? <p className="bo-error" role="alert">{error}</p> : null}
      {applying ? (
        <DirectoryDialog title={t("back_office.access.apply_title", { plural })} onClose={() => setApplying(null)}>
          <div className="bo-form">
            {applying.preview ? (
              applying.preview.changed === 0 ? <p>{t("back_office.access.apply_none", { plural })}</p> : <>
                <p>{t("back_office.access.apply_count", { count: applying.preview.changed, rule: ruleText(rule, model, object.id) })}</p>
                {applying.preview.privateToOthers > 0 ? <p><strong>{t("back_office.access.apply_private", { count: applying.preview.privateToOthers })}</strong></p> : null}
              </>
            ) : applying.busy ? <p className="bo-muted">{t("projects.loading")}</p> : null}
            {applying.error ? <p className="bo-error" role="alert">{applying.error}</p> : null}
            <div className="bo-modal-footer">
              <Button size="sm" onClick={() => setApplying(null)}>{t("common.cancel")}</Button>
              {applying.preview && applying.preview.changed > 0 ? (
                <Button size="sm" variant="solid" color="accent" disabled={applying.busy} onClick={() => void apply(true)}>{t("back_office.access.apply_confirm")}</Button>
              ) : null}
            </div>
          </div>
        </DirectoryDialog>
      ) : null}
    </fieldset>
  );
}
