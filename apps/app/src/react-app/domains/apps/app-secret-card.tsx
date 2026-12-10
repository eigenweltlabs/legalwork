import { useId, useState } from "react";
import { KeyRound, LoaderCircle, LockKeyhole } from "lucide-react";
import type { AppSecretRequest } from "@legalwork/types/apps";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { InlineCard, InlineCardFooter, InlineCardHeader } from "@/components/chat/inline-card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { t } from "@/i18n";
import { useAppSecretMutations, useAppSecrets } from "./app-queries";

/**
 * LegalWork's secure card for one of an app's keys: in the chat when the
 * assistant asks (`legalwork_app_secret_request`), over the app when its
 * `web.fetch` finds the key missing. The value belongs only to this card: it
 * goes to LegalWork's server with the owner's token and never into the chat,
 * the form's answer or the app. Whoever asked learns only whether one is entered.
 */
export function AppSecretCard({ request, client, busy, onDone }: {
  request: AppSecretRequest;
  client?: LegalworkServerClient | null;
  busy: boolean;
  onDone: (entered: boolean) => void;
}) {
  const id = useId();
  const available = Boolean(client?.canApprove);
  const reader = available && client ? client : null;
  const { secrets, isLoading, error } = useAppSecrets(reader, request.appId);
  const mutations = useAppSecretMutations(reader, request.appId);
  const secret = secrets.find((each) => each.name === request.name);
  const [value, setValue] = useState("");
  const [picked, setPicked] = useState<string[] | null>(null);
  const [failed, setFailed] = useState(false);
  const hosts = picked ?? secret?.approved ?? secret?.hosts ?? [];
  const disabled = busy || mutations.set.isPending;
  const changing = secret?.source === "own";
  const editable = available && !isLoading && !error && secret && secret.source !== "firm" ? secret : null;
  const ready = editable !== null && (value !== "" || changing) && hosts.length > 0;
  const save = () => {
    if (!ready || disabled) return;
    setFailed(false);
    mutations.set.mutate({ name: request.name, value: value === "" ? undefined : value, hosts }, {
      onSuccess: () => { setValue(""); onDone(true); },
      onError: () => setFailed(true),
    });
  };
  const rowClass = "grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-3 border-b border-border/50 px-5 py-2.5";
  return <InlineCard>
    <form data-private data-ph-mask aria-label={t("apps.secrets.request_title", { app: request.appName })} onSubmit={(event) => { event.preventDefault(); save(); }}>
      <InlineCardHeader icon={<KeyRound className="size-3.5 text-muted-foreground" />} title={t("apps.secrets.request_title", { app: request.appName })} />
      <div className={rowClass}>
        <span className="pt-0.5 text-xs text-muted-foreground">{t("apps.secrets.title")}</span>
        <div className="min-w-0">
          <p className="break-all font-mono text-[13px] font-medium">{request.name}</p>
          <p className="text-sm leading-relaxed text-muted-foreground">{secret?.description || t("apps.secrets.request_body")}</p>
        </div>
      </div>
      {!available ? <p role="alert" className="px-5 py-3 text-xs text-muted-foreground">{t("apps.secrets.request_unavailable")}</p> : null}
      {available && isLoading ? <p role="status" className="px-5 py-3 text-xs text-muted-foreground">{t("common.loading")}</p> : null}
      {available && error ? <p role="alert" className="px-5 py-3 text-xs text-destructive">{t("apps.secrets.request_load_failed")}</p> : null}
      {available && !isLoading && !error && !secret ? <p role="alert" className="px-5 py-3 text-xs text-destructive">{t("apps.secrets.request_unknown")}</p> : null}
      {secret?.source === "firm" ? <p role="status" className="px-5 py-3 text-sm">{t("apps.secrets.firm")}</p> : null}
      {editable ? <div className="space-y-3 px-5 py-4">
        <div className="space-y-1.5">
          <label htmlFor={`${id}-value`} className="text-xs font-medium">{t("apps.secrets.value_label", { name: request.name })}</label>
          <Input id={`${id}-value`} autoFocus type="password" autoComplete="off" spellCheck={false} value={value} disabled={disabled}
            placeholder={changing ? t("apps.secrets.value_keep") : undefined} className="font-mono"
            onChange={(event) => setValue(event.currentTarget.value)} />
        </div>
        <fieldset className="grid gap-1.5" disabled={disabled}>
          <legend className="mb-1 text-xs font-medium">{t("apps.secrets.hosts_label")}</legend>
          {editable.hosts.map((host) => (
            <label key={host} className="flex items-center gap-2.5 text-sm">
              <Checkbox checked={hosts.includes(host)} onCheckedChange={(checked) => setPicked(checked ? [...hosts, host] : hosts.filter((each) => each !== host))} />
              <span className="font-mono text-[13px]">{host}</span>
            </label>
          ))}
        </fieldset>
      </div> : null}
      {failed ? <p role="alert" className="mx-5 mb-3 rounded-lg bg-destructive/5 px-3 py-2 text-xs text-destructive">{t("apps.secrets.request_save_failed")}</p> : null}
      <InlineCardFooter className="flex-wrap">
        <span className="mr-auto flex items-center gap-1.5 text-[11px] text-muted-foreground"><LockKeyhole className="size-3" />{t("apps.secrets.request_privacy")}</span>
        {editable ? <>
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => { setValue(""); onDone(false); }}>{t("common.cancel")}</Button>
          <Button type="submit" size="sm" disabled={disabled || !ready}>
            {mutations.set.isPending ? <LoaderCircle className="size-3.5 animate-spin" /> : null}{t("common.save")}
          </Button>
        </> : secret?.source === "firm"
          ? <Button type="button" size="sm" disabled={busy} onClick={() => onDone(true)}>{t("common.continue")}</Button>
          : <Button type="button" variant="ghost" size="sm" disabled={busy || (available && isLoading)} onClick={() => onDone(false)}>{t("common.close")}</Button>}
      </InlineCardFooter>
    </form>
  </InlineCard>;
}
