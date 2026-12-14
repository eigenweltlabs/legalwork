import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { Button } from "twenty-ui/primitives/input";
import { z, type BackOfficeExternal, type BackOfficeRecord } from "@legalwork/types/back-office";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { openDesktopUrl } from "@/app/lib/desktop";
import { t } from "@/i18n";
import { ConnectComputerDialog, ExternalProblemSchema, externalFailure, externalProblemText, externalStateKey, useExternalTime } from "./external-settings";

/** A record's details from its system (apps/server/src/back-office/external.ts, `externalDetails`). */
export const ExternalDetailsAnswerSchema = z.object({
  system: z.string(),
  fetchedAt: z.string().nullable(),
  cached: z.boolean(),
  details: z.array(z.object({ label: z.string(), value: z.string() })),
  url: z.string().nullable(),
  problem: z.union([ExternalProblemSchema, z.enum(["gone", "not_connected"])]).nullable(),
});
/** Only an http(s) address from the source is offered, and only to open in the system browser. */
export function externalLink(url: string | null) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** "Details from <system>" in the record panel: what the system says now, or the copy this computer read last. */
export function ExternalRecordDetails({ client, team, record, source }: {
  client: LegalworkServerClient; team: boolean; record: BackOfficeRecord; source: BackOfficeExternal;
}) {
  const cache = useQueryClient();
  const key = ["back-office-external-details", client.baseUrl, team, record.id];
  const details = useQuery({ queryKey: key, retry: false, staleTime: 60_000,
    queryFn: async () => ExternalDetailsAnswerSchema.parse(await client.backOffice(`/records/${encodeURIComponent(record.id)}/external`, { team })) });
  const [connecting, setConnecting] = useState(false);
  const time = useExternalTime();
  const data = details.data, link = externalLink(data?.url ?? null), system = source.system;
  return (
    // A block of its own across the panel, as Projects and Tasks and deadlines below it: heading and Refresh in one row.
    <section className="bo-native-links bo-external-block min-w-0 space-y-1" aria-label={t("back_office.external.details_title", { system })}>
      <div className="bo-schema-heading">
        <strong>{t("back_office.external.details_title", { system })}</strong>
        <Button size="sm" variant="ghost" disabled={details.isFetching} startIcon={<RefreshCw size={13} />} onClick={() => void details.refetch()}>
          {t("back_office.external.refresh")}
        </Button>
      </div>
      {!data ? <p className="bo-muted">{details.isError ? externalFailure(details.error, source.runner) : t("projects.loading")}</p> : <>
        {data.problem === "not_connected" ? <div className="space-y-1">
          <p className="bo-muted">{t("back_office.external.details_connect", { system })}</p>
          <Button size="sm" onClick={() => setConnecting(true)}>{t("back_office.external.connect")}</Button>
        </div> : data.problem === "gone" ? <p className="bo-muted">{t("back_office.external.details_gone", { system })}</p>
          : data.problem ? <p className="bo-error" role="status">{externalProblemText(data.problem, source.runner)}</p> : null}
        {/* Up to 100 rows of up to 4,000 characters: labels wrap between words (inside one only when it is too long), values anywhere; the list scrolls inside the panel. */}
        {data.details.length ? <dl className="bo-external-details grid max-h-96 min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-2 gap-y-1 overflow-y-auto">
          {data.details.map((item, index) => <div key={index} className="contents">
            <dt className="bo-muted min-w-0 [overflow-wrap:break-word]">{item.label}</dt><dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.value}</dd>
          </div>)}
        </dl> : data.problem ? null : <p className="bo-muted">{t("back_office.external.details_none", { system })}</p>}
        {data.fetchedAt ? <p className="bo-muted">{t("back_office.external.as_of", { time: time(data.fetchedAt) })}</p> : null}
        {link ? <Button size="sm" variant="ghost" startIcon={<ArrowUpRight size={14} />} onClick={() => void openDesktopUrl(link)}>{t("back_office.external.open_in", { system })}</Button> : null}
      </>}
      {connecting ? <ConnectComputerDialog client={client} team={team} objectId={record.objectId} system={system} onClose={() => setConnecting(false)}
        onDone={() => { setConnecting(false); void cache.invalidateQueries({ queryKey: externalStateKey(client, team, record.objectId) }); void details.refetch(); }} /> : null}
    </section>
  );
}
