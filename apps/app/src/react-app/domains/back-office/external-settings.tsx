import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox, Input, Radio, RadioGroup } from "twenty-ui/primitives/input";
import { z, BackOfficeExternalSchema, type BackOfficeExternal, type BackOfficeModel, type BackOfficeObject } from "@legalwork/types/back-office";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { DirectoryDialog } from "./twenty-controls";
import { displayBackOfficeObject } from "./labels";
import { inSentence } from "./record-sharing";

const PROBLEMS = ["unreachable", "refused", "invalid_answer", "too_large", "address", "timeout", "removals_held"] as const;
export const ExternalProblemSchema = z.enum(PROBLEMS);
/** A type's source as the server's Settings route gives it (apps/server/src/back-office/external.ts). */
export const ExternalStateSchema = z.object({
  objectId: z.string(),
  revision: z.number(),
  external: BackOfficeExternalSchema.nullable(),
  canChange: z.boolean(),
  available: z.boolean(),
  /** The firm's server calls other systems (its host decides); without it only the computers are offered. */
  firmRunner: z.boolean().default(false),
  here: z.enum(["not_needed", "connected", "not_connected"]),
  status: z.object({
    lastUpdatedAt: z.string().nullable(), count: z.number(), heldRemovals: z.number().nullable(), heldPass: z.number().nullable().default(null), passActive: z.boolean(),
    problem: z.object({ reason: ExternalProblemSchema, at: z.string() }).nullable(),
  }).nullable(),
});
type ExternalState = z.infer<typeof ExternalStateSchema>;

/** What a problem means, in the words the server uses too. */
export const externalProblemText = (reason: z.infer<typeof ExternalProblemSchema>, runner?: BackOfficeExternal["runner"]) =>
  t(runner === "firm" && (reason === "address" || reason === "unreachable") ? `back_office.external.problem_firm.${reason}` : `back_office.external.problem.${reason}`);
/** A failed call to the system in this screen's words; other refusals as the server words them, as the neighbouring settings show them. */
export const externalFailure = (error: unknown, runner?: BackOfficeExternal["runner"]) => {
  if (error instanceof LegalworkServerError && error.code === "back_office_external_firm_runner_off") return t("back_office.external.firm_runner_off");
  const reason = error instanceof LegalworkServerError ? ExternalProblemSchema.safeParse(z.object({ reason: z.unknown() }).safeParse(error.details).data?.reason) : null;
  if (reason?.success) return externalProblemText(reason.data, runner);
  return error instanceof Error ? error.message : t("back_office.model_failed");
};
export const externalStateKey = (client: LegalworkServerClient, team: boolean, objectId: string) => ["back-office-external", client.baseUrl, team, objectId];
const path = (objectId: string, rest = "") => `/objects/${encodeURIComponent(objectId)}/external${rest}`;
export function useExternalTime() {
  const locale = useLocale();
  return (value: string) => new Date(value).toLocaleString(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
/** An address the source schema takes: https or http, nothing secret in it. */
const validAddress = (address: string) => BackOfficeExternalSchema.shape.address.safeParse(address).success;
/** The firm's server calls only https:// on port 443. */
const firmAddress = (address: string) => address.startsWith("https://") && ["", "443"].includes(new URL(address).port);

/** This computer's own access key for a system its computers call (any member). */
export function ConnectComputerDialog({ client, team, objectId, system, onClose, onDone }: {
  client: LegalworkServerClient; team: boolean; objectId: string; system: string; onClose: () => void; onDone: (state: ExternalState) => void;
}) {
  const [accessKey, setAccessKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    if (!accessKey) return setError(t("back_office.external.key_required"));
    setBusy(true);
    setError("");
    try {
      onDone(ExternalStateSchema.parse(await client.backOffice(path(objectId, "/key"), { method: "PUT", team, body: { accessKey } })));
    } catch (cause) {
      setError(externalFailure(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <DirectoryDialog title={t("back_office.external.connect_computer_title", { system })} onClose={onClose}>
      <form className="bo-form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>
          {t("back_office.external.access_key")}
          <Input type="password" autoComplete="off" value={accessKey} onChange={event => setAccessKey(event.target.value)} disabled={busy} />
        </label>
        <p className="bo-muted">{t("back_office.external.key_saved_computer")}</p>
        {busy ? <p className="bo-muted" role="status">{t("back_office.external.testing")}</p> : null}
        {error ? <p className="bo-error" role="alert">{error}</p> : null}
        <div className="bo-modal-footer">
          <Button size="sm" type="button" onClick={onClose}>{t("common.cancel")}</Button>
          <Button size="sm" type="submit" variant="solid" color="accent" disabled={busy}>{t("back_office.external.connect")}</Button>
        </div>
      </form>
    </DirectoryDialog>
  );
}

/** Connect a system, or change its connection: name, who reaches it, address, access key. */
function ConnectSystemDialog({ client, team, firmRunner, model, object, current, keyHere, revision, onClose, onDone }: {
  firmRunner: boolean;
  client: LegalworkServerClient; team: boolean; model: BackOfficeModel; object: BackOfficeObject; current: BackOfficeExternal | null; keyHere: boolean; revision: number;
  onClose: () => void; onDone: (state: ExternalState) => Promise<void>;
}) {
  const [system, setSystem] = useState(current?.system ?? "");
  // In a firm whose server calls no other systems, the computers are the only way: no choice is shown.
  const choice = !team || firmRunner;
  const [runner, setRunner] = useState<BackOfficeExternal["runner"]>(choice ? current?.runner ?? "computer" : "computer");
  const [address, setAddress] = useState(current?.address ?? "");
  const [accessKey, setAccessKey] = useState("");
  const clients = model.objects.find(item => item.id === "clients");
  const [alsoClients, setAlsoClients] = useState(Boolean(current && clients?.external?.key === current.key));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const moved = Boolean(current && address.trim() !== current.address);
  // A new connection, another address or another way to reach it, or this computer holds none for it: the key is entered (again).
  const keyNeeded = !current || moved || runner !== current.runner || runner === "computer" && !keyHere;
  const save = async () => {
    const name = system.trim(), at = address.trim();
    if (!name) return setError(t("back_office.external.system_required"));
    if (!validAddress(at)) return setError(t("back_office.external.address_invalid"));
    if (runner === "firm" && !firmAddress(at)) return setError(t("back_office.external.problem_firm.address"));
    if (keyNeeded && !accessKey) return setError(t("back_office.external.key_required"));
    if (runner === "firm" && accessKey && accessKey.length < 8) return setError(t("back_office.external.key_short"));
    setBusy(true);
    setError("");
    try {
      await onDone(ExternalStateSchema.parse(await client.backOffice(path(object.id), { method: "PUT", team, body: {
        revision, external: { ...(current ? { key: current.key } : {}), system: name, kind: "http-json", runner, address: at },
        ...(accessKey ? { accessKey } : {}), ...(object.id === "matters" ? { alsoClients } : {}),
      } })));
    } catch (cause) {
      setError(externalFailure(cause, runner));
      setBusy(false);
    }
  };
  const shown = displayBackOfficeObject(object);
  return (
    <DirectoryDialog title={t(current ? "back_office.external.change" : "back_office.external.connect_system")} onClose={onClose}>
      <form className="bo-form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>
          {t("back_office.external.system_name")}
          <Input value={system} maxLength={60} onChange={event => setSystem(event.target.value)} disabled={busy} />
          <span className="bo-muted">{t("back_office.external.system_hint")}</span>
        </label>
        {choice ? <fieldset className="space-y-2">
          <legend>{t("back_office.external.runner")}</legend>
          <RadioGroup value={runner} onValueChange={value => setRunner(value === "firm" ? "firm" : "computer")} disabled={busy} aria-label={t("back_office.external.runner")}>
            <label className="flex items-start gap-2">
              <Radio value="computer" />
              <span>{t("back_office.external.runner_computer")}<br /><span className="bo-muted">{t("back_office.external.runner_computer_hint")}</span></span>
            </label>
            <label className="flex items-start gap-2">
              <Radio value="firm" disabled={!team} />
              <span>{t("back_office.external.runner_firm")}<br /><span className="bo-muted">{t(team ? "back_office.external.runner_firm_hint" : "back_office.external.runner_firm_needs_sync")}</span></span>
            </label>
          </RadioGroup>
        </fieldset> : null}
        <label>
          {t("back_office.external.address")}
          <Input value={address} inputMode="url" autoComplete="off" onChange={event => setAddress(event.target.value)} disabled={busy} />
          <span className="bo-muted">{t(runner === "firm" ? "back_office.external.address_hint_firm" : "back_office.external.address_hint")}</span>
          {moved ? <span className="bo-muted" role="status">{t("back_office.external.address_changed")}</span> : null}
        </label>
        <label>
          {t("back_office.external.access_key")}
          <Input type="password" autoComplete="off" value={accessKey} onChange={event => setAccessKey(event.target.value)} disabled={busy} />
          <span className="bo-muted">
            {t(runner === "firm" ? "back_office.external.key_saved_firm" : "back_office.external.key_saved_computer")}
            {keyNeeded ? "" : ` ${t("back_office.external.key_keep")}`}
          </span>
        </label>
        {object.id === "matters" && clients && !clients.archived ? (
          <label className="flex items-center gap-2">
            <Checkbox checked={alsoClients} disabled={busy} onCheckedChange={checked => setAlsoClients(checked === true)} />
            {t("back_office.external.also_clients")}
          </label>
        ) : null}
        {!current && object.id === "matters" && object.createProjects ? <p className="bo-muted">{t("back_office.external.projects_warning", { system: system.trim() || shown.plural })}</p> : null}
        {busy ? <p className="bo-muted" role="status">{t("back_office.external.testing")}</p> : null}
        {error ? <p className="bo-error" role="alert">{error}</p> : null}
        <div className="bo-modal-footer">
          <Button size="sm" type="button" onClick={onClose}>{t("common.cancel")}</Button>
          <Button size="sm" type="submit" variant="solid" color="accent" disabled={busy}>{t(current ? "back_office.external.save" : "back_office.external.connect")}</Button>
        </div>
      </form>
    </DirectoryDialog>
  );
}

/**
 * "Records from another system" in a type's Settings (matters and clients): connect a system, its status, this
 * computer's key, Update now, held removals and Disconnect. Firm administrators (in this computer's own directory, the
 * user) change it; others see it and may connect their own computer.
 */
export function ExternalSettings({ client, team, model, object, onChanged }: {
  client: LegalworkServerClient; team: boolean; model: BackOfficeModel; object: BackOfficeObject; onChanged: () => Promise<void>;
}) {
  const cache = useQueryClient();
  const key = externalStateKey(client, team, object.id);
  const state = useQuery({ queryKey: [...key, model.revision], retry: false, queryFn: async () => ExternalStateSchema.parse(await client.backOffice(path(object.id), { team })) });
  const [dialog, setDialog] = useState<"connect" | "computer" | "remove" | "disconnect" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // How many the last "Remove" archived, as the answer says (at the firm only those this admin may read).
  const [removed, setRemoved] = useState<number | null>(null);
  const time = useExternalTime();
  const data = state.data;
  if (!data) return state.isError ? <p className="bo-muted">{externalFailure(state.error)}</p> : null;
  const shown = displayBackOfficeObject(object);
  const source = data.external, status = data.status;
  const named = (count: number) => inSentence(count === 1 ? shown.label : shown.plural);
  const show = (next: ExternalState) => cache.setQueryData([...key, model.revision], next);
  const done = async (next: ExternalState) => {
    setDialog(null);
    show(next);
    await onChanged();
  };
  const act = async (run: () => Promise<unknown>, changed = false) => {
    setBusy(true);
    setError("");
    setRemoved(null);
    try {
      const next = ExternalStateSchema.parse(await run());
      setDialog(null);
      show(next);
      if (changed) await onChanged();
    } catch (cause) {
      // The records to remove changed since they were shown: say so and show them as they are now.
      const changedHeld = cause instanceof LegalworkServerError && cause.status === 409 && dialog === "remove";
      setError(changedHeld ? t("back_office.external.remove_changed") : externalFailure(cause, source?.runner));
      if (changedHeld) { setDialog(null); await state.refetch(); }
    } finally {
      setBusy(false);
    }
  };
  const update = () => act(() => client.backOffice(path(object.id, "/update"), { method: "POST", team, body: {} }));
  const remove = () => act(async () => {
    const answer = await client.backOffice(path(object.id, "/removals"), { method: "POST", team, body: { heldPass: status?.heldPass, heldRemovals: status?.heldRemovals } });
    setRemoved(z.object({ archived: z.number() }).safeParse(answer).data?.archived ?? null);
    return answer;
  });
  const disconnect = () => act(() => client.backOffice(path(object.id), { method: "PUT", team, body: { revision: data.revision, external: null } }), true);
  const held = status?.heldRemovals ?? 0;

  return (
    <fieldset className="space-y-2">
      <legend>{t("back_office.external.title")}</legend>
      {!data.available ? <p className="bo-muted">{t("back_office.external.needs_update")}</p> : !source ? (
        <>
          <p>{t("back_office.external.kept", { plural: shown.plural })}</p>
          {data.canChange
            ? <div><Button size="sm" type="button" onClick={() => setDialog("connect")}>{t("back_office.external.connect_system")}</Button></div>
            : <p className="bo-muted">{t("back_office.external.admin_decides")}</p>}
        </>
      ) : (
        <>
          <p>{t(object.id === "clients" ? "back_office.external.connected_clients"
            : model.objects.some(item => item.id === "clients" && item.external?.key === source.key) ? "back_office.external.connected_matters_clients" : "back_office.external.connected_matters",
          { plural: shown.plural, system: source.system })}</p>
          {/* Saved as run by the firm's server, which calls no other systems here: said in place of the address problem. */}
          {team && source.runner === "firm" && !data.firmRunner ? <p className="bo-error" role="status">{t("back_office.external.firm_runner_off_status")}</p> : <p className={status?.problem ? "bo-error" : "bo-muted"} role="status">
            {status?.problem
              ? `${status.problem.reason === "removals_held" ? [t("back_office.external.held", { count: held, name: named(held), system: source.system }),
                // In a firm's directory, a member who is not an administrator learns who can remove them.
                ...(team && !data.canChange ? [t("back_office.external.held_admin", { count: held })] : [])].join(" ") : externalProblemText(status.problem.reason, source.runner)} ${t("back_office.external.since", { time: time(status.problem.at) })}`
              : status?.passActive ? t("back_office.external.updating")
              : status?.lastUpdatedAt ? t("back_office.external.status", { time: time(status.lastUpdatedAt), count: status.count, name: named(status.count) })
              : status ? t("back_office.external.not_updated") : null}
          </p>}
          {data.here !== "not_needed" ? (
            <div className="space-y-1">
              <p>{t(data.here === "connected" ? "back_office.external.this_computer_connected" : "back_office.external.this_computer_not_connected")}</p>
              {data.here === "not_connected" ? <p className="bo-muted">{t("back_office.external.not_connected_hint")}</p> : null}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" type="button" disabled={busy} onClick={() => void update()}>{t("back_office.external.update_now")}</Button>
            {data.here !== "not_needed" ? (
              <Button size="sm" type="button" disabled={busy} onClick={() => setDialog("computer")}>
                {t(data.here === "connected" ? "back_office.external.change_key" : "back_office.external.connect_computer")}
              </Button>
            ) : null}
            {data.canChange ? <>
              <Button size="sm" type="button" disabled={busy} onClick={() => setDialog("connect")}>{t("back_office.external.change")}</Button>
              {held > 0 && status?.heldPass ? <Button size="sm" type="button" disabled={busy} onClick={() => setDialog("remove")}>{t("back_office.external.remove", { count: held, name: named(held) })}</Button> : null}
              <Button size="sm" type="button" color="danger" disabled={busy} onClick={() => setDialog("disconnect")}>{t("back_office.external.disconnect")}</Button>
            </> : <p className="bo-muted">{t("back_office.external.admin_decides")}</p>}
          </div>
        </>
      )}
      {removed !== null ? <p className="bo-muted" role="status">{t("back_office.external.removed", { count: removed, name: named(removed) })}</p> : null}
      {error && !dialog ? <p className="bo-error" role="alert">{error}</p> : null}
      {dialog === "connect" ? <ConnectSystemDialog client={client} team={team} firmRunner={data.firmRunner} model={model} object={object} current={source} keyHere={data.here === "connected"} revision={data.revision} onClose={() => setDialog(null)} onDone={done} /> : null}
      {dialog === "computer" && source ? <ConnectComputerDialog client={client} team={team} objectId={object.id} system={source.system} onClose={() => setDialog(null)} onDone={next => { setDialog(null); show(next); }} /> : null}
      {(dialog === "remove" || dialog === "disconnect") && source ? (
        <DirectoryDialog title={dialog === "remove" ? t("back_office.external.remove_title", { count: held, name: named(held) }) : t("back_office.external.disconnect_title", { system: source.system })} onClose={() => setDialog(null)}>
          <div className="bo-form">
            <p>{dialog === "remove"
              ? t("back_office.external.remove_body", { count: held, name: named(held), system: source.system })
              : t("back_office.external.disconnect_body", { plural: shown.plural })}</p>
            {error ? <p className="bo-error" role="alert">{error}</p> : null}
            <div className="bo-modal-footer">
              <Button size="sm" type="button" onClick={() => setDialog(null)}>{t("common.cancel")}</Button>
              <Button size="sm" type="button" variant="solid" color="danger" disabled={busy} onClick={() => void (dialog === "remove" ? remove() : disconnect())}>
                {dialog === "remove" ? t("back_office.external.remove_confirm") : t("back_office.external.disconnect")}
              </Button>
            </div>
          </div>
        </DirectoryDialog>
      ) : null}
    </fieldset>
  );
}
