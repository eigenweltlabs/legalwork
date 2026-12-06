import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Building2, Server, ArrowDownUp, UserRound } from "lucide-react";
import { RequestsInboxView, RequestPerson, serverLabels } from "./requests-view";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import {
  firmQueryScope,
  accountParams,
  handleAccessError,
  statusLabels,
  type RequestConnection,
} from "./request-shared";
import {
  LegalworkServerError,
  type EigenweltAccountIdentity,
  type LegalworkServerClient,
} from "@/app/lib/legalwork-server";
import { FilterSelect } from "@/components/filter-select";
import { useTaskMembers } from "../tasks/tasks-queries";
import { PageLoading, PageLoadingSpinner } from "@/components/page";
import { t } from "@/i18n";
import { RequestDetailView } from "./request-detail";

export function FirmRequestsPage({
  client,
  account,
  checking,
  startChat, workspaceId, embeddedQuery, visible = true,
}: {
  client: LegalworkServerClient | null;
  account: EigenweltAccountIdentity | null;
  checking: boolean; workspaceId: string; embeddedQuery?: string; visible?: boolean;
  startChat: RequestConnection["startChat"];
}) {
  if (checking)
    return (
      <PageLoading>
        <PageLoadingSpinner />
      </PageLoading>
    );
  if (!client || !account) return embeddedQuery !== undefined ? null : <Navigate to="/home" replace />;
  return (
    <RequestsWorkspace
      key={JSON.stringify([
        client.credentialScope,
        account.orgId,
        account.userId,
      ])}
      workspaceId={workspaceId} embeddedQuery={embeddedQuery} visible={visible}
      client={client}
      account={account}
      startChat={startChat}
    />
  );
}
function RequestsWorkspace(connection: RequestConnection & {workspaceId: string; embeddedQuery?: string; visible: boolean}) {
  const { client, account, startChat } = connection;
  const [routeParams, setRouteParams] = useSearchParams();
  const [localParams, setLocalParams] = useState(() => new URLSearchParams(connection.embeddedQuery));
  const embedded = connection.embeddedQuery !== undefined;
  const params = embedded ? localParams : routeParams;
  const change = (values: Record<string,string>, replace = false) => {
    const next = new URLSearchParams(params);
    for (const [k,v] of Object.entries(values)) { if (v) next.set(k,v); else next.delete(k); }
    if (embedded) setLocalParams(next);
    else setRouteParams(next, {replace});
  };
  const server = params.get("server") ?? "";
  const id = params.get("request");
  const search = params.get("search") ?? "";
  const [input, setInput] = useState(search);
  const clientFilter = params.get("clientFilter") ?? "";
  const sort = params.get("sort") || "createdAt";
  const serverFilter = params.get("serverFilter") ?? "";
  const assigned = params.get("assigned") === "me" ? "me" : "all";
  const direction = params.get("direction") === "asc" ? "asc" : "desc";
  const number = Math.max(0,Number(params.get("page")) || 0);
  const cursor = params.get("cursor") ?? "";
  const {data: members} = useTaskMembers({client, workspaceId: connection.workspaceId});
  const filter = (values: Record<string,string>) => change({...values,page:"",cursor:""}, true);
  useEffect(() => setInput(search), [search]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (search !== input.trim()) {
        filter({search:input.trim()});
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [input, search]);

  const result = useQuery({
    queryKey: [
      ...firmQueryScope(connection),
      "list",
      serverFilter, clientFilter, sort, assigned,
      search,
      direction,
      cursor,
    ],
    queryFn: ({ signal }) => {
      const query = accountParams(account);
      for (const [k, v] of Object.entries({
        allServers: "1",
        serverFilter, clientFilter, sort, assigned,
        search,
        direction,
        cursor,
      }))
        if (v) query.set(k, v);
      return client.clientRequests(query, signal).then(page => ({...page, number})).catch(handleAccessError);
    },
    enabled: !id && connection.visible,
    placeholderData: (previous) => previous,
    retry: false,
    staleTime: 120_000,
    refetchInterval: id || !connection.visible ? false : 120_000,
    refetchIntervalInBackground: false,
  });
  const page = result.data;
  const servers = page?.servers ?? [];
  const names = serverLabels(servers);
  const serverOptions = [...names].map(([value,label])=>({value,label}));
  const denied =
    result.error instanceof LegalworkServerError &&
    [401, 403].includes(result.error.status);
  const target = (row?: {server:string;id:string}) => {
    const next = new URLSearchParams(params);
    if (row) { next.set("server",row.server); next.set("request",row.id); }
    else { next.delete("server"); next.delete("request"); }
    return {pathname:"/requests",search:next.toString() ? "?"+next.toString() : ""};
  };
  if (id && server)
    return (
      <RequestDetailView
        key={server + id}
        {...connection}
        server={server}
        id={id}
        chatOnLoad={params.get("action")==="chat" ? ()=>{change({action:""},true);startChat(server,id);} : undefined}
        back={target()} onBack={embedded ? () => change({server:"",request:""}) : undefined} visible={connection.visible}
      />
    );
  const data = denied ? undefined : page;
  const total = data && Object.values(data.statusCounts).reduce((a,b)=>a+b,0);
  return <main className="min-w-0 flex-1 overflow-y-auto p-5 md:p-8">
    <RequestsInboxView labels={{
      title:t("requests.title"),summary:t("requests.summary"),total:t("requests.total"),
      states:{new:t(statusLabels.new),in_progress:t(statusLabels.in_progress),waiting:t(statusLabels.waiting),done:t(statusLabels.done)},
      search:t("requests.search"),refresh:t("tasks.refresh"),noClient:t("requests.no_client"),guest:t("requests.guest"),unavailable:t("requests.name_unavailable"),columns:["requests.subject","requests.server","requests.client","requests.submitted_by","requests.assignee","requests.status","requests.date"].map(key=>t(key)),
      chat:t("requests.chat"), empty:t(search || clientFilter || serverFilter || assigned==="me" ? "requests.no_matches" : "requests.empty"),
      next:t("common.next_page"), previous:t("common.previous_page"),
      range:(from,to,total)=>t("common.page_range",{from,to,total:String(total)}),
    }} rows={data?.requests} servers={names} counts={data?.statusCounts} total={total} page={data?.number ?? 0}
    busy={result.isFetching} search={input} onSearch={setInput} onRefresh={()=>void result.refetch()}
    onPage={n=>{const value=n>number ? data?.nextCursor : data?.previousCursor;if(n===0||value)change({page:String(n),cursor:value||""});}}
    feedback={result.isError ? <p role="alert" className="text-sm text-destructive">{t("requests.failed")}</p> : result.isPending ? <PageLoading><PageLoadingSpinner/></PageLoading> : null}
    link={row=><Link to={target(row)} onClick={embedded ? e=>{e.preventDefault();change({server:row.server,request:row.id});}:undefined}>{row.subject}</Link>}
    assignee={row=><RequestAssignee id={row.assignee} account={account} members={members}/>} onChat={startChat}
    filters={<><FilterSelect icon={Server} label={t("requests.server_filter")} disabled={!page || Boolean(result.error)} value={serverFilter || "__all__"} active={Boolean(serverFilter)}
            options={[{value:"__all__",label:t("requests.all_servers")}, ...serverOptions]}
            onChange={value => filter({serverFilter:value === "__all__" ? "" : value})} />
          <FilterSelect icon={Building2} label={t("requests.client_filter")} value={clientFilter || "__all__"} active={Boolean(clientFilter)} disabled={!page || Boolean(result.error)}
            options={[{value:"__all__",label:t("requests.all_clients")},...(data?.clients??[]).map(c=>({value:c.id??"__none__",label:c.name || t(c.id?"requests.unlinked_client":"requests.no_client")}))]}
            onChange={v=>filter({clientFilter:v==="__all__"?"":v})}/>
          <FilterSelect icon={UserRound} label={t("requests.assignee")} value={assigned} active={assigned === "me"}
            options={[{value:"all",label:t("requests.all_assignees")},{value:"me",label:t("requests.mine")}]}
            onChange={value => filter({assigned:value})} />
          <FilterSelect icon={ArrowDownUp} label={t("requests.order")} value={sort === "createdAt" ? direction : sort}
            options={[{value:"desc",label:t("requests.newest")},{value:"asc",label:t("requests.oldest")},{value:"subject",label:t("requests.sort_subject")},{value:"status",label:t("requests.status")}]}
            onChange={value => filter({sort:value === "subject" || value === "status" ? value : "createdAt", direction:value==="desc"?"desc":"asc"})} />
</>}/>
  </main>;
}
function RequestAssignee({id,account,members}: {id?: string|null;account:EigenweltAccountIdentity;members?:{userId:string;name:string|null;email:string|null}[]}) {
  const member = id ? members?.find(m => m.userId === id) : undefined;
  const self = Boolean(id && id === account.userId);
  const name = self ? account.userName || account.userEmail : member?.name || member?.email;
  return <RequestPerson assigned={Boolean(id)} name={name} label={self ? t("tasks.assignee_you") : name || t(id ? "requests.assigned" : "requests.unassigned")} />;
}
