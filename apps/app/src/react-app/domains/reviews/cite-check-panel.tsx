import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, FilePlus2, FileText, X } from "lucide-react";
import type { CiteCheckCategory, CiteCheckDecision, CiteCheckItem, CiteCheckProviderDefaults } from "@legalwork/types/cite-check";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ArtifactFrame } from "../session/artifacts/artifact-frame";
import { PreviewLoading } from "../session/artifacts/preview";
import { useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { t } from "@/i18n";

const categories: CiteCheckCategory[] = ["case-law", "statutes-regulations", "scientific-literature", "patents", "trademarks", "other"];
const categoryLabel = (category: CiteCheckCategory) => t(`cite_check.category_${category === "case-law" ? "case_law" : category === "statutes-regulations" ? "statutes" : category === "scientific-literature" ? "scientific" : category}`);
export function CiteCheckPanel({ client, workspaceId, draftPath, name, onClose }: {
  client: LegalworkServerClient; workspaceId: string; draftPath: string; name: string; onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const requestPanelTab = useRequestPanelTab();
  const key = ["cite-check", workspaceId, draftPath, client.baseUrl];
  const query = useQuery({ queryKey: key, queryFn: () => client.getCiteCheck(workspaceId, draftPath) });
  const [anchor, setAnchor] = useState("");
  const [citation, setCitation] = useState("");
  const [category, setCategory] = useState<CiteCheckCategory>("case-law");
  const [integrationId, setIntegrationId] = useState("");
  const [sourcePath, setSourcePath] = useState("");
  const [sourceQuote, setSourceQuote] = useState("");
  const [page, setPage] = useState("");
  const [note, setNote] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [browsePath, setBrowsePath] = useState("");
  const [browseOpen, setBrowseOpen] = useState(false);
  const integrations = useQuery({ queryKey: ["cite-check-integrations", workspaceId, client.baseUrl], queryFn: () => client.listMcp(workspaceId) });
  const appDefaultsKey = ["cite-check-app-defaults", workspaceId, client.baseUrl];
  const appDefaultsQuery = useQuery({ queryKey: appDefaultsKey, queryFn: () => client.getCiteCheckDefaults(workspaceId) });
  const appProviderDefaults = appDefaultsQuery.data ?? {};
  const browse = useQuery({ queryKey: ["cite-check-files", workspaceId, browsePath, client.baseUrl], queryFn: () => client.listWorkspaceDirectory(workspaceId, browsePath), enabled: browseOpen });
  const add = useMutation({ mutationFn: () => client.addCiteCheckItem(workspaceId, query.data!.id, {
    anchor, citation, category, sourcePath: sourcePath.trim() || null, sourceQuote,
    integrationId: integrationId || query.data?.providerDefaults[category] || appProviderDefaults[category] || null,
    page: page ? Number(page) : null,
  }), onSuccess: value => { queryClient.setQueryData(key, value); setAnchor(""); setCitation(""); setSourcePath(""); setSourceQuote(""); setPage(""); setError(null); }, onError: cause => setError(cause instanceof Error ? cause.message : t("cite_check.add_error")) });
  const saveProviders = useMutation({ mutationFn: (providers: CiteCheckProviderDefaults) => client.saveCiteCheckProviders(workspaceId, query.data!.id, providers), onSuccess: value => queryClient.setQueryData(key, value), onError: cause => setError(cause instanceof Error ? cause.message : t("cite_check.defaults_error")) });
  const saveAppDefaults = useMutation({ mutationFn: (providers: CiteCheckProviderDefaults) => client.saveCiteCheckDefaults(workspaceId, providers), onSuccess: value => queryClient.setQueryData(appDefaultsKey, value), onError: cause => setError(cause instanceof Error ? cause.message : t("cite_check.defaults_error")) });
  const decide = useMutation({ mutationFn: ({ item, decision }: { item: CiteCheckItem; decision: "yes" | "no" | "yes-note" }) => client.recordCiteCheckDecision(workspaceId, query.data!.id, { itemId: item.id, decision, ...(decision === "yes-note" ? { note: note[item.id] ?? "" } : {}) }), onSuccess: value => { queryClient.setQueryData(key, value); setError(null); }, onError: cause => setError(cause instanceof Error ? cause.message : t("cite_check.decision_error")) });
  const openSource = (item: CiteCheckItem) => {
    if (!item.sourcePath) return;
    const label = item.sourcePath.split("/").at(-1) ?? item.sourcePath;
    if (item.verification === "verified" && item.page && /\.(?:pdf|png|jpe?g|webp)$/i.test(item.sourcePath)) {
      requestPanelTab({ id: `cite-check-source:${query.data?.id}:${item.id}`, type: "artifact", label, value: item.sourcePath, preview: classifyOpenTarget(item.sourcePath, "file"), sourcePage: item.page, citeCheckSource: { documentId: query.data!.id, itemId: item.id } });
    } else requestPanelTab({ id: `cite-check-source:${query.data?.id}:${item.id}`, type: "artifact", label, value: item.sourcePath, preview: classifyOpenTarget(item.sourcePath, "file"), ...(item.page ? { sourcePage: item.page } : {}) });
  };
  const latestDecision = (item: CiteCheckItem): CiteCheckDecision | undefined => item.decisions.at(-1);
  const availableIntegrations = (integrations.data?.items ?? []).filter(item => item.config.enabled && !item.disabledByTools);
  const selectCategory = (value: string) => {
    const next = categories.find(entry => entry === value);
    if (next) { setCategory(next); setIntegrationId(""); }
  };
  const setAppDefault = (value: CiteCheckCategory, integration: string) => {
    const next = { ...appProviderDefaults, [value]: integration || null };
    void saveAppDefaults.mutateAsync(next).catch(() => undefined);
  };
  const uploadSource = async (file: File) => {
    const path = `Review documents/${crypto.randomUUID()}-${file.name.replace(/[\\/\u0000-\u001f]/g, "_")}`;
    const source = { projectId: workspaceId, workspaceId, path, name: file.name };
    const result = await client.importProjectFile(workspaceId, path, source, await file.arrayBuffer());
    setSourcePath(result.path);
  };
  return <ArtifactFrame title={name} icon={<Check className="size-4" />} expandable actions={<Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("cite_check.close")}><X className="size-4" /></Button>}>
    {query.isPending ? <PreviewLoading /> : query.error ? <p className="p-4 text-sm text-destructive">{query.error instanceof Error ? query.error.message : t("cite_check.load_error")}</p> : query.data && <div className="min-h-0 flex-1 overflow-auto p-4">
      <p className="mb-4 text-sm text-muted-foreground">{t("cite_check.intro")}</p>
      <details className="mb-4 rounded-lg border p-3"><summary className="cursor-pointer font-medium">{t("cite_check.defaults")}</summary><div className="mt-3 space-y-2">{categories.map(item => <div key={item} className="grid grid-cols-[1fr_1fr] items-center gap-2"><label className="text-sm" htmlFor={`cite-app-${item}`}>{t("cite_check.app_default", { category: categoryLabel(item) })}</label><select id={`cite-app-${item}`} className="h-9 rounded-md border bg-background px-3 text-sm" value={appProviderDefaults[item] ?? ""} onChange={event => setAppDefault(item, event.target.value)}><option value="">{t("cite_check.none")}</option>{availableIntegrations.map(integration => <option key={integration.name} value={integration.name}>{integration.name}</option>)}</select><label className="text-sm" htmlFor={`cite-draft-${item}`}>{t("cite_check.draft_override", { category: categoryLabel(item) })}</label><select id={`cite-draft-${item}`} className="h-9 rounded-md border bg-background px-3 text-sm" value={query.data.providerDefaults[item] === undefined ? "__app__" : query.data.providerDefaults[item] ?? ""} onChange={event => { const providers = { ...query.data!.providerDefaults }; if (event.target.value === "__app__") delete providers[item]; else providers[item] = event.target.value || null; void saveProviders.mutateAsync(providers).catch(() => undefined); }}><option value="__app__">{t("cite_check.use_app_default")}</option><option value="">{t("cite_check.none")}</option>{availableIntegrations.map(integration => <option key={integration.name} value={integration.name}>{integration.name}</option>)}</select></div>)}</div></details>
      <form className="space-y-3 rounded-lg border p-3" onSubmit={event => { event.preventDefault(); void add.mutateAsync().catch(() => undefined); }}>
        <h2 className="font-medium">{t("cite_check.add_item")}</h2>
        <Textarea value={anchor} onChange={event => setAnchor(event.target.value)} placeholder={t("cite_check.anchor_placeholder")} required maxLength={12000} />
        <Input value={citation} onChange={event => setCitation(event.target.value)} placeholder={t("cite_check.citation_placeholder")} required maxLength={4000} />
        <select className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={category} onChange={event => selectCategory(event.target.value)} aria-label={t("cite_check.citation_type")}>{categories.map(item => <option key={item} value={item}>{categoryLabel(item)}</option>)}</select>
        {query.data.providerDefaults[category] !== undefined && <p className="text-xs text-muted-foreground">{t("cite_check.document_default", { provider: query.data.providerDefaults[category] ?? t("cite_check.none") })}</p>}
        <select className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={integrationId || "__default__"} onChange={event => setIntegrationId(event.target.value === "__default__" ? "" : event.target.value)} aria-label={t("cite_check.integration_override")}>
          <option value="__default__">{t("cite_check.use_default")}</option>{availableIntegrations.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select>
        <details onToggle={event => { if (event.currentTarget.open) setBrowseOpen(true); }} className="rounded border p-2 text-sm"><summary className="cursor-pointer">{t("cite_check.choose_source")}</summary>
          <div className="mt-2 flex items-center gap-2"><Input value={browsePath} onChange={event => setBrowsePath(event.target.value)} placeholder={t("cite_check.folder_path")} /><Button type="button" size="sm" variant="outline" onClick={() => void browse.refetch()}>{t("cite_check.browse")}</Button></div>
          {browse.data && <ul className="mt-2 max-h-36 space-y-1 overflow-auto">{browse.data.entries.map(entry => <li key={entry.path}><Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => entry.kind === "dir" ? setBrowsePath(entry.path) : setSourcePath(entry.path)}>{entry.kind === "dir" ? "📁 " : "📄 "}{entry.name}</Button></li>)}</ul>}
        </details>
        <label className="block text-xs text-muted-foreground">{t("cite_check.upload_source")}<input className="mt-1 block w-full text-sm" type="file" onChange={event => { const file = event.target.files?.[0]; if (file) void uploadSource(file).catch(cause => setError(cause instanceof Error ? cause.message : t("cite_check.upload_error"))); }} /></label>
        <Input value={sourcePath} onChange={event => setSourcePath(event.target.value)} placeholder={t("cite_check.source_path")} />
        <Textarea value={sourceQuote} onChange={event => setSourceQuote(event.target.value)} placeholder={t("cite_check.quote_placeholder")} maxLength={12000} />
        <Input type="number" min="1" value={page} onChange={event => setPage(event.target.value)} placeholder={t("cite_check.page_placeholder")} />
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <Button type="submit" size="sm" disabled={add.isPending || !anchor.trim() || !citation.trim()}><FilePlus2 className="size-4" />{t("cite_check.add_item_button")}</Button>
      </form>
      <ol className="mt-5 space-y-3">{query.data.items.map(item => {
        const disposition = latestDecision(item);
        const provider = item.integrationId ?? query.data.providerDefaults[item.category] ?? appProviderDefaults[item.category];
        return <li key={item.id} className="rounded-lg border p-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{categoryLabel(item.category)}</span>{provider && <><span>·</span><span>{provider}</span></>}<span>·</span><span className={item.verification === "verified" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}>{item.verification === "verified" ? t("cite_check.verified", { source: t(`cite_check.${item.verificationSource ?? "native"}`) }) : item.verification === "stale" ? t("cite_check.stale") : t("cite_check.unresolved")}</span></div>
          <blockquote className="my-2 border-l-2 pl-3 text-sm">{item.anchor}</blockquote><p className="text-sm font-medium">{item.citation}</p>
          {item.sourcePath && <Button variant="link" size="sm" className="h-auto px-0" onClick={() => openSource(item)}><FileText className="size-3" />{item.sourcePath}{item.page ? ` · p. ${item.page}` : ""}</Button>}
          {item.sourceQuote && <p className="my-2 text-sm text-muted-foreground">“{item.sourceQuote}”</p>}
          {disposition ? <p className="mt-2 text-xs text-muted-foreground">{t("cite_check.latest_decision", { decision: disposition.decision.replace("-", " + "), actor: disposition.actor, date: new Date(disposition.createdAt).toLocaleString(), note: disposition.note ? ` · ${disposition.note}` : "" })}</p> : <p className="mt-2 text-xs text-muted-foreground">{t("cite_check.no_decision")}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2"><Button variant="outline" size="sm" disabled={decide.isPending} onClick={() => void decide.mutateAsync({ item, decision: "yes" }).catch(() => undefined)}>{t("cite_check.yes")}</Button><Button variant="outline" size="sm" disabled={decide.isPending} onClick={() => void decide.mutateAsync({ item, decision: "no" }).catch(() => undefined)}>{t("cite_check.no")}</Button><Input aria-label={t("cite_check.decision_note")} className="min-w-36 flex-1" value={note[item.id] ?? ""} onChange={event => setNote(current => ({ ...current, [item.id]: event.target.value }))} placeholder={t("cite_check.decision_note")} /><Button variant="outline" size="sm" disabled={decide.isPending || !note[item.id]?.trim()} onClick={() => void decide.mutateAsync({ item, decision: "yes-note" }).catch(() => undefined)}>{t("cite_check.yes_note")}</Button></div>
        </li>;
      })}</ol>
    </div>}
  </ArtifactFrame>;
}
