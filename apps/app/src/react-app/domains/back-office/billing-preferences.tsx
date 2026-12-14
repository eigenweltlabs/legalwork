import { roundingKeys, scopeKeys } from "./timesheet-labels";
import { cloneElement, useId, useMemo, useState, type ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SettingsNotice } from "../settings/settings-section";
import { LayoutStack, LayoutSectionItem } from "../settings/settings-layout";
import { TimeSelect, TimeSetting, TimeSettingsGroup, TimeSwitch } from "./time-settings-controls";
import { BillingWordRules } from "./billing-word-rules";
import { t } from "@/i18n";
import {
  BindingTerms,
  BillingImpact,
  EffectiveTerms,
  projectBindingTerms,
  type BillingContext,
} from "./billing-impact";
import {
  appliedTimePolicies,
  roundingModes,
  resolveTimePolicy,
  type TimeEntry,
  type TimePolicy,
} from "@legalwork/types/timesheet";
import type { BillingProps } from "./billing-components";
import { useBillingPolicyAutosave } from "./billing-policy-autosave";
import { BackOfficeTheme } from "./twenty-controls";
import { reviewPeriod } from "./billing-amounts";
import "./billing-review.css";

type Scope = TimePolicy["scope"];
const scopes = ["firm", "matter", "client", "project"] as const;

type InvoiceRateEditor = {
  workerId: string;
  onClose: () => void;
  validate?: (policy: TimePolicy) => string | undefined;
};

function InheritableToggle({
  label,
  value,
  inherited,
  disabled,
  onChange,
}: {
  label: string;
  value?: boolean;
  inherited: boolean;
  disabled?: boolean;
  onChange: (value: boolean | undefined) => void;
}) {
  return (
    <TimeSwitch
      label={label}
      checked={value ?? inherited}
      disabled={disabled}
      onChange={onChange}
      description={
        value === undefined ? (
          t("back_office.billing.inherited")
        ) : (
          <button
            type="button"
            className="text-muted-foreground underline underline-offset-2"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            {t("back_office.billing.inherit")}
          </button>
        )
      }
    />
  );
}
function Rule({
  name,
  children,
  description,
}: {
  name: string;
  children: ReactElement<{ id?: string }>;
  description?: string;
}) {
  const id = useId();
  return (
    <TimeSetting title={<label htmlFor={id}>{name}</label>} description={description}>
      {cloneElement(children, { id })}
    </TimeSetting>
  );
}
function rateValue(value: string) {
  return value.trim() ? Number(value) : undefined;
}

function PolicyForm({
  state,
  onCommand,
  scope,
  targetId,
  date,
  base,
  inherited,
  entriesAffected,
  context,
  section,
  invoiceRateEditor,
  finance = true,
}: BillingProps & {
  /** Without finance the firm sends no rates or currencies: the fees are not shown. */
  finance?: boolean;
  scope: Scope;
  targetId: string;
  date: string;
  base?: TimePolicy;
  inherited: ReturnType<typeof resolveTimePolicy>;
  entriesAffected: TimeEntry[];
  context: BillingContext;
  section: "rules" | "review" | "rates";
  invoiceRateEditor?: InvoiceRateEditor;
}) {
  const baseline = useMemo<TimePolicy>(() => {
    const {
      incrementException: receipt,
      incrementExceptionReason: _oldReason,
      agreementClientId: _agreement,
      stopwatchRoundUp,
      ...editable
    } = base ?? {};
    const draft = {
      ...editable,
      ...(scope === "matter" && stopwatchRoundUp !== undefined && { stopwatchRoundUp }),
      scope,
      targetId,
      effectiveFrom: date,
      revision: base?.effectiveFrom === date ? base.revision : 0,
    };
    if (base?.effectiveFrom === date && receipt) {
      const terms = projectBindingTerms(state, draft);
      const matches = terms.every((term) =>
        receipt.terms.some(
          (ref) =>
            ref.clientId === term.clientId &&
            ref.revision === term.revision &&
            ref.effectiveFrom === term.effectiveFrom &&
            ref.incrementMinutes === term.incrementMinutes,
        ),
      );
      if (terms.length > 0 && matches) return { ...draft, incrementExceptionReason: receipt.reason };
    }
    return draft;
  }, [base, scope, targetId, date, state]);
  const { policy, stage, save, pending, error, invalid, dirty } = useBillingPolicyAutosave(baseline, onCommand);
  const [limitCode, setLimitCode] = useState("");
  const [worker, setWorker] = useState("");
  const [addedWorkers, setAddedWorkers] = useState<string[]>([]);
  const [rateError, setRateError] = useState("");
  const workerRates = new Map([
    ...(invoiceRateEditor ? [invoiceRateEditor.workerId] : addedWorkers)
      .map((id): [string, number | undefined] => [id, undefined]),
    ...Object.entries({ ...inherited.workerRates, ...policy.workerRates }),
  ]);
  function commit(value: TimePolicy) {
    if (state.canManage && (!projectBindingTerms(state, value).length || value.incrementExceptionReason?.trim())) {
      void save(value);
    }
  }
  function change(fields: Partial<TimePolicy>, persist = true) {
    const next = { ...policy, ...fields };
    stage(next);
    setRateError("");
    if (persist && !invoiceRateEditor) commit(next);
  }
  function update<K extends keyof TimePolicy>(key: K, value: TimePolicy[K], persist = true) {
    change({ [key]: value }, persist);
  }
  function updateMap(key: "activityLimits" | "workerRates", id: string, value?: number, persist = true) {
    const map = { ...policy[key] };
    if (value === undefined) delete map[id];
    else map[id] = value;
    update(key, Object.keys(map).length ? map : undefined, persist);
  }
  const clientBound = scope === "client" && (policy.bindingIncrement ?? Boolean(inherited.bindingClientTerm));
  const strict = policy.enforceIncrement ?? inherited.enforceIncrement;
  const increment = policy.incrementMinutes ?? inherited.incrementMinutes;
  const bindingTerms = projectBindingTerms(state, policy);
  const needsReason = bindingTerms.length > 0 && !policy.incrementExceptionReason?.trim();
  const readOnly = !state.canManage;
  async function saveRate() {
    if (!invoiceRateEditor || readOnly || pending || needsReason || !dirty) return;
    const failure = invoiceRateEditor.validate?.(policy);
    if (failure) {
      setRateError(failure);
      return;
    }
    if (await save(policy)) invoiceRateEditor.onClose();
  }
  const review = section === "review";
  const bindingException = bindingTerms.length > 0 && (
    <BindingTerms
      state={state}
      terms={bindingTerms}
      value={policy.incrementExceptionReason ?? ""}
      onChange={(reason) => update("incrementExceptionReason", reason || undefined, false)}
    />
  );
  return (
    <div className={invoiceRateEditor ? "bo-time-policy bo-invoice-rate-editor" : "bo-time-policy"}>
      <fieldset
        disabled={readOnly || Boolean(invoiceRateEditor && pending)}
        aria-label={t(review ? "timesheets.review_assignment" : "back_office.billing.time_rules")}
        onBlur={event => {
          const input = event.target;
          if (!invoiceRateEditor && input.matches("input, textarea")) commit(policy);
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type !== "checkbox") {
            if (invoiceRateEditor) {
              event.preventDefault();
              void saveRate();
            } else event.target.blur();
          }
        }}
      >
        <LayoutStack>
          {review && <TimeSettingsGroup title={t("timesheets.review_assignment")}>
            <Rule name={t("back_office.billing.reviewer")} description={t("timesheets.assignment_hint")}>
              <TimeSelect
                label={t("back_office.billing.reviewer")}
                disabled={readOnly}
                value={policy.reviewerId ?? ""}
                options={[
                  {
                    id: "",
                    name: t("back_office.billing.inherit_value", {
                      value:
                        state.people.find((p) => p.id === inherited.reviewerId)?.name ||
                        t("back_office.billing.unassigned"),
                    }),
                  },
                  ...state.people.filter((p) => !p.directoryOnly),
                ]}
                onChange={(next) => update("reviewerId", next || undefined)}
              />
            </Rule>
            {bindingException}
          </TimeSettingsGroup>}
          {section === "rules" && <TimeSettingsGroup title={t("back_office.billing.time_rules")}>
            {scope === "client" && (
              <TimeSwitch
                label={t("back_office.billing.binding")}
                disabled={readOnly}
                checked={clientBound}
                onChange={v => change({ bindingIncrement: v, enforceIncrement: v ? true : policy.enforceIncrement })}
              />
            )}
            {bindingException}
            <InheritableToggle
              label={t("back_office.billing.enforce")}
              disabled={readOnly || clientBound}
              value={clientBound ? true : policy.enforceIncrement}
              inherited={inherited.enforceIncrement}
              onChange={(v) => update("enforceIncrement", v)}
            />
            <Rule
              name={t("back_office.billing.increment")}
              description={
                strict
                  ? t("back_office.billing.examples", { a: increment, b: increment * 2, c: increment * 3 })
                  : t("back_office.billing.free_minutes")
              }
            >
              <Input
                type="number"
                min={1}
                max={1440}
                step={1}
                value={policy.incrementMinutes ?? ""}
                placeholder={String(inherited.incrementMinutes)}
                onChange={(e) => update("incrementMinutes", rateValue(e.target.value), false)}
              />
            </Rule>
            <Rule name={t("back_office.billing.rounding")}>
              <TimeSelect
                label={t("back_office.billing.rounding")}
                disabled={readOnly}
                value={policy.rounding ?? ""}
                options={[
                  {
                    id: "",
                    name: t("back_office.billing.inherit_value", {
                      value: t(roundingKeys[inherited.rounding]),
                    }),
                  },
                  ...roundingModes.map((mode) => ({ id: mode, name: t(roundingKeys[mode]) })),
                ]}
                onChange={(next) =>
                  update(
                    "rounding",
                    roundingModes.find((mode) => mode === next),
                  )
                }
              />
            </Rule>
            {scope === "matter" && (
              <TimeSwitch
                label={t("back_office.billing.stopwatch_round_up")}
                description={t("back_office.billing.stopwatch_round_hint")}
                disabled={readOnly}
                checked={policy.stopwatchRoundUp ?? inherited.stopwatchRoundUp}
                onChange={(value) => update("stopwatchRoundUp", value)}
              />
            )}
            <Rule name={t("timeWorkspace.minimumMinutes")}>
              <Input type="number" min={1} max={1440} step={1} value={policy.minimumMinutes ?? ""}
                placeholder={inherited.minimumMinutes?.toString()} onChange={event => update("minimumMinutes", rateValue(event.target.value), false)} />
            </Rule>
            <Rule name={t("back_office.billing.maximum")}>
              <Input
                type="number"
                min={1}
                max={1440}
                step={1}
                value={policy.maxMinutes ?? ""}
                placeholder={String(inherited.maxMinutes)}
                onChange={(e) => update("maxMinutes", rateValue(e.target.value), false)}
              />
            </Rule>
            <LayoutSectionItem>
              <details>
                <summary>{t("back_office.billing.exceptions")}</summary>
                {Object.entries({ ...inherited.activityLimits, ...policy.activityLimits }).map(
                  ([code, val]) => (
                    <Rule key={code} name={code}>
                      <Input
                        aria-label={t("back_office.billing.limit_for", { code })}
                        type="number"
                        min={1}
                        step={1}
                        max={1440}
                        placeholder={String(val)}
                        value={policy.activityLimits?.[code] ?? ""}
                        onChange={(e) => updateMap("activityLimits", code, rateValue(e.target.value), false)}
                      />
                    </Rule>
                  ),
                )}
                <div className="bo-billing-subrow">
                  <Input
                    aria-label={t("back_office.billing.activity_code")}
                    placeholder={t("back_office.billing.activity_code")}
                    value={limitCode}
                    onChange={(e) => setLimitCode(e.target.value)}
                    maxLength={20}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={!limitCode.trim()}
                    onClick={() => {
                      updateMap(
                        "activityLimits",
                        limitCode.trim().toUpperCase(),
                        policy.maxMinutes ?? inherited.maxMinutes,
                      );
                      setLimitCode("");
                    }}
                  >
                    {t("back_office.billing.add_exception")}
                  </Button>
                </div>
              </details>
            </LayoutSectionItem>
          </TimeSettingsGroup>}
          {section === "rules" && <TimeSettingsGroup title={t("back_office.billing.invoice_words")}>
            <Rule name={t("back_office.billing.language")}>
              <Input
                placeholder={inherited.language}
                value={policy.language ?? ""}
                onChange={(e) => update("language", e.target.value || undefined, false)}
              />
            </Rule>
            {scope === "firm" && (
              <LayoutSectionItem>
                <BillingWordRules
                  label={t("back_office.billing.activity_labels")}
                  fromLabel={t("back_office.billing.activity_code")}
                  toLabel={t("back_office.billing.activity_label")}
                  values={policy.activityLabels}
                  inherited={inherited.activityLabels}
                  onChange={(labels, persist) => update("activityLabels", labels, persist)}
                />
              </LayoutSectionItem>
            )}
            <InheritableToggle
              label={t("back_office.billing.action_first")}
              disabled={readOnly}
              value={policy.actionFirst}
              inherited={inherited.actionFirst}
              onChange={(v) => update("actionFirst", v)}
            />
            <LayoutSectionItem>
              <BillingWordRules
                label={t("back_office.billing.action_words")}
                fromLabel={t("back_office.billing.activity_code")}
                toLabel={t("back_office.billing.action_word")}
                values={policy.actionWords}
                inherited={inherited.actionWords}
                onChange={(v, persist) => update("actionWords", v, persist)}
              />
            </LayoutSectionItem>
            <LayoutSectionItem>
              <BillingWordRules
                label={t("back_office.billing.word_rules")}
                fromLabel={t("back_office.billing.written")}
                toLabel={t("back_office.billing.preferred")}
                values={policy.narrativeCorrections}
                inherited={inherited.narrativeCorrections}
                onChange={(v, persist) => update("narrativeCorrections", v, persist)}
              />
            </LayoutSectionItem>
            <Rule name={t("back_office.billing.example")}>
              <Textarea
                maxLength={500}
                value={policy.narrativeExample ?? ""}
                placeholder={inherited.narrativeExample}
                onChange={(e) => update("narrativeExample", e.target.value || undefined, false)}
              />
            </Rule>
          </TimeSettingsGroup>}
          {!review && finance && <TimeSettingsGroup title={invoiceRateEditor ? undefined : t("back_office.billing.fees")}>
            <Rule name={t("back_office.billing.currency")}>
              <Input
                maxLength={3}
                pattern="[A-Za-z]{3}"
                value={policy.currency ?? ""}
                placeholder={inherited.currency}
                onChange={(e) => update("currency", e.target.value.toUpperCase() || undefined, false)}
              />
            </Rule>
            <Rule name={t("back_office.billing.hourly_rate")}>
              <Input
                type="number"
                step="0.01"
                min={0}
                value={policy.hourlyRate ?? ""}
                placeholder={inherited.hourlyRate?.toString()}
                onChange={(e) => update("hourlyRate", rateValue(e.target.value), false)}
              />
            </Rule>
            {[...workerRates].filter(([id]) => !invoiceRateEditor || id === invoiceRateEditor.workerId).map(([id, val]) => (
              <Rule key={id} name={state.people.find((p) => p.id === id)?.name || id}>
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder={val === undefined ? undefined : String(val)}
                  value={policy.workerRates?.[id] ?? ""}
                  onChange={(e) => updateMap("workerRates", id, rateValue(e.target.value), false)}
                />
              </Rule>
            ))}
            {!invoiceRateEditor && <LayoutSectionItem>
              <div className="bo-billing-subrow">
                <TimeSelect
                  label={t("back_office.billing.worker")}
                  placeholder={t("back_office.billing.worker")}
                  value={worker}
                  disabled={readOnly}
                  options={state.people.filter(person => !person.directoryOnly && !workerRates.has(person.id))}
                  onChange={setWorker}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!worker}
                  onClick={() => {
                    setAddedWorkers(previous => [...previous, worker]);
                    setWorker("");
                  }}
                >
                  {t("back_office.billing.add_rate")}
                </Button>
              </div>
            </LayoutSectionItem>}
            {section === "rates" && bindingException}
          </TimeSettingsGroup>}
        </LayoutStack>
      </fieldset>
      {section !== "rates" && <BackOfficeTheme>
        <div className="bo-billing gap-4">
          {section === "rules" && <EffectiveTerms state={state} context={context} finance={finance} />}
          <BillingImpact state={state} policy={policy} entries={entriesAffected} />
        </div>
      </BackOfficeTheme>}
      {pending && <span role="status" className="sr-only">{t("common.saving")}</span>}
      {needsReason && dirty && state.canManage && <p role="status" className="text-xs text-muted-foreground">{t("back_office.billing.exception_pending")}</p>}
      {(error || invalid || rateError) && (
        <SettingsNotice tone="error">
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3">
            <span>{rateError || (invalid ? t("back_office.billing.invalid_setting") : error)}</span>
            {!invoiceRateEditor && !invalid && <Button type="button" variant="outline" size="sm" disabled={readOnly || pending || needsReason} onClick={() => commit(policy)}>
              {t("timesheets.retry")}
            </Button>}
          </div>
        </SettingsNotice>
      )}
      {invoiceRateEditor && <DialogFooter className="shrink-0">
        <Button type="button" variant="outline" disabled={pending} onClick={invoiceRateEditor.onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="button" disabled={readOnly || pending || needsReason || !dirty} onClick={() => void saveRate()}>
          {t(pending ? "common.saving" : "invoiceReview.save_rate")}
        </Button>
      </DialogFooter>}
    </div>
  );
}

export function BillingPreferences({
  accountScope,
  state,
  onCommand,
  initialProjectId,
  initialMatterId,
  initialClientId,
  initialDate,
  invoiceRateEditor,
  section,
  finance = true,
}: BillingProps & {
  /** Without finance (the firm sends no money): no fees. */
  finance?: boolean;
  accountScope?: string;
  initialProjectId?: string;
  initialMatterId?: string;
  initialClientId?: string;
  initialDate?: string;
  section: "rules" | "review" | "rates";
  invoiceRateEditor?: InvoiceRateEditor;
}) {
  const [scope, setScope] = useState<Scope>(
    initialProjectId ? "project" : initialMatterId ? "matter" : initialClientId ? "client" : "firm",
  );
  const [target, setTarget] = useState(initialProjectId || initialMatterId || initialClientId || "");
  const [date, setDate] = useState(() => initialDate ?? reviewPeriod().to);
  const [matterContext, setMatterContext] = useState(initialMatterId ?? "");
  const [clientContext, setClientContext] = useState(initialClientId ?? "");
  const options = (s: Scope) =>
    s === "project" ? state.projects : s === "matter" ? state.matters : s === "client" ? state.clients : [];
  const project = scope === "project" ? state.projects.find((p) => p.id === target) : undefined;
  const matters = state.matters.filter((m) =>
    scope === "matter" ? m.id === target : project?.matterIds.includes(m.id),
  );
  const matter = matters.find((m) => m.id === matterContext) ?? matters[0];
  const clients = state.clients.filter((c) =>
    scope === "client" ? c.id === target : matter?.clientIds.includes(c.id),
  );
  const client = clients.find((c) => c.id === clientContext) ?? clients[0];
  const targetId = scope === "firm" ? "firm" : target;
  const editable = appliedTimePolicies(state.policies, scope, targetId, date, client?.id).findLast(
    (p) => p.revision > 0,
  );
  const inherited = resolveTimePolicy(
    state.policies.filter((p) => p.scope !== scope || p.targetId !== targetId || !p.revision),
    client?.id ?? "",
    matter?.id ?? "",
    date,
    project?.id,
  );
  const affected = state.entries.filter(
    (e) =>
      ["confirmed", "submitted", "pending"].includes(e.status) &&
      e.date >= date &&
      (scope === "firm" ||
        (scope === "project" ? e.projectId : scope === "matter" ? e.matterId : e.clientId) === targetId),
  );
  return (
    <LayoutStack className="bo-time-preferences min-h-0">
      {!invoiceRateEditor && <TimeSettingsGroup>
        <Rule name={t("back_office.billing.scope")}>
          <TimeSelect
            label={t("back_office.billing.scope")}
            value={scope}
            options={scopes.map((id) => ({ id, name: t(scopeKeys[id]) }))}
            onChange={(next) => {
              const item = scopes.find((scope) => scope === next);
              if (!item) return;
              setScope(item);
              setTarget(options(item)[0]?.id ?? "");
              setClientContext("");
              setMatterContext("");
            }}
          />
        </Rule>
        {scope !== "firm" && (
          <Rule name={t(scopeKeys[scope])}>
            <TimeSelect
              label={t("back_office.billing.target")}
              value={target}
              options={
                options(scope).some((p) => p.id === target)
                  ? options(scope)
                  : [{ id: target, name: t("back_office.billing.choose_target") }, ...options(scope)]
              }
              onChange={(id) => {
                setTarget(id);
                setClientContext("");
                setMatterContext("");
              }}
            />
          </Rule>
        )}
        {matters.length > 1 && (
          <Rule name={t("back_office.billing.matter")}>
            <TimeSelect
              label={t("back_office.billing.matter")}
              value={matter?.id ?? ""}
              options={matters}
              onChange={(id) => {
                setMatterContext(id);
                setClientContext("");
              }}
            />
          </Rule>
        )}
        {clients.length > 1 && (
          <Rule name={t("back_office.billing.client")}>
            <TimeSelect
              label={t("back_office.billing.client")}
              value={client?.id ?? ""}
              options={clients}
              onChange={setClientContext}
            />
          </Rule>
        )}
        <Rule name={t("back_office.billing.effective")}>
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Rule>
      </TimeSettingsGroup>}
      {!date || (scope !== "firm" && !options(scope).some((o) => o.id === target)) ? (
        <p className="text-sm text-muted-foreground">{t("back_office.billing.choose_target")}</p>
      ) : (
        <PolicyForm
          key={JSON.stringify([accountScope, scope, targetId, date])}
          state={state}
          onCommand={onCommand}
          scope={scope}
          targetId={targetId}
          date={date}
          base={editable}
          inherited={inherited}
          entriesAffected={affected}
          section={section}
          invoiceRateEditor={invoiceRateEditor}
          finance={finance}
          context={{
            date,
            clientId: client?.id ?? "",
            matterId: matter?.id ?? "",
            projectId: project?.id,
          }}
        />
      )}
    </LayoutStack>
  );
}
