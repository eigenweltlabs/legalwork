import { useEffect } from "react";
import type { LegalworkTaskMember } from "@/app/lib/legalwork-server";
import { RequestAssignee } from "./request-assignee";
import { RequestHeading, RequestSections } from "./requests-view";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, type To } from "react-router-dom";
import { ArrowLeft, Download, Send } from "lucide-react";
import type { RequestStatus } from "@legalwork/types/client-requests";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { PageLoading, PageLoadingSpinner } from "@/components/page";
import { t } from "@/i18n";
import {
  accountParams,
  firmQueryScope,
  handleAccessError,

  statusLabels,
  type RequestConnection,
} from "./request-shared";

function answer(value: unknown): string {
  if (typeof value === "boolean")
    return t(value ? "requests.yes" : "requests.no");
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(answer).join(", ");
  if (typeof value === "object")
    return Object.entries(value)
      .map(([k, v]) => k.replaceAll("_", " ") + ": " + answer(v))
      .join("\n");
  return String(value);
}
function Pager({
  stack,
  next,
  change,
}: {
  stack: string[];
  next: string | null;
  change: (v: string[]) => void;
}) {
  if (!stack.length && !next) return null;
  return (
    <div className="flex gap-2">
      <Button
        variant="ghost"
        size="sm"
        disabled={!stack.length}
        onClick={() => change(stack.slice(0, -1))}
      >
        {t("common.previous_page")}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        disabled={!next}
        onClick={() => {
          if (next) change([...stack, next]);
        }}
      >
        {t("common.next_page")}
      </Button>
    </div>
  );
}
export function RequestDetailView({
  server,
  id,
  back, onBack, chatOnLoad, visible = true, members,
  ...connection
}: RequestConnection & { members: LegalworkTaskMember[]; server: string; id: string; back: To; onBack?: () => void; chatOnLoad?: () => void; visible?: boolean }) {
  const { client, account, startChat } = connection;
  const [messagePages, setMessagePages] = useState<string[]>([]),
    [filePages, setFilePages] = useState<string[]>([]);
  const [reply, setReply] = useState(""),
    [status, setStatus] = useState<RequestStatus | null>(null);
  const retryKey = useRef(crypto.randomUUID());
  const pending = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const cache = useQueryClient();
  const scope = firmQueryScope(connection);
  const query = useQuery({
    queryKey: [
      ...scope,
      "detail",
      server,
      id,
      messagePages.at(-1),
      filePages.at(-1),
    ],
    queryFn: ({ signal }) => {
      const params = accountParams(account);
      if (messagePages.length)
        params.set("messagesCursor", messagePages[messagePages.length - 1]);
      if (filePages.length)
        params.set("filesCursor", filePages[filePages.length - 1]);
      return client
        .clientRequestDetail(params, server, id, signal)
        .catch(handleAccessError);
    },
    enabled: visible,
    retry: false,
    staleTime: 120_000,
  });
  async function act(job: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await job();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("requests.failed"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function send() {
    await client.replyToClientRequest(
      accountParams(account),
      server,
      id,
      reply.trim(),
      retryKey.current,
    );
    setReply("");
    retryKey.current = crypto.randomUUID();
    setMessagePages([]);
    await cache.invalidateQueries({
      queryKey: [...scope, "detail", server, id],
    });
  }
  async function save() {
    if (!status) return;
    await client.setClientRequestStatus(
      accountParams(account),
      server,
      id,
      status,
    );
    setStatus(null);
    await cache.invalidateQueries({ queryKey: scope });
  }
  async function download(file: string) {
    const attachment = await client.clientRequestFile(
      accountParams(account),
      server,
      id,
      file,
    );
    const bytes = Uint8Array.from(atob(attachment.data), (c) =>
      c.charCodeAt(0),
    );
    const url = URL.createObjectURL(
      new Blob([bytes], { type: "application/octet-stream" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = attachment.name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  const detail = query.data;
  const openedChat = useRef(false);
  useEffect(()=>{
    if (!chatOnLoad) { openedChat.current=false; return; }
    if (detail && !openedChat.current) { openedChat.current=true;chatOnLoad(); }
  },[chatOnLoad,detail]);
  return (
    <main className="min-w-0 flex-1 overflow-y-auto p-5 md:p-8">
      <article className="rq-detail space-y-6">
        <Link
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:underline"
          to={back} onClick={onBack ? e=>{e.preventDefault();onBack();} : undefined}
        >
          <ArrowLeft className="size-4" />
          {t("requests.title")}
        </Link>
        {query.isError ? (
          <div role="alert">
            {t("requests.failed")}{" "}
            <Button variant="outline" onClick={() => void query.refetch()}>
              {t("tasks.retry")}
            </Button>
          </div>
        ) : !detail ? (
          <PageLoading>
            <PageLoadingSpinner />
          </PageLoading>
        ) : (
          <>
            <RequestHeading attribution={<p><span>{t("requests.client")}: {detail.clientName || t(detail.client ? "requests.name_unavailable":"requests.no_client")}</span><span>{t("requests.submitted_by")}: {detail.submitterName || t(detail.submitter ? "requests.name_unavailable":"requests.guest")}</span></p>} title={detail.subject} server={server} status={detail.status} statusLabel={t(statusLabels[detail.status])}
                createdAt={detail.createdAt} onChat={()=>startChat(server,id)} chat={t("requests.chat")} />
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">{t("requests.assignee")}</span>
              <RequestAssignee connection={connection} server={server} request={detail} members={members} />
            </div>
            <RequestSections fields={detail.fields} question={detail.question} answer={answer} labels={{submission:t("requests.submission"),files:t("requests.files"),conversation:t("requests.conversation")}}
            status={<form
              className="flex flex-wrap items-center gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void act(save);
              }}
            >
              <label htmlFor="request-status" className="text-sm font-medium">
                {t("requests.status")}
              </label>
              <select
                id="request-status"
                className="h-9 rounded-md border bg-background px-2 text-sm"
                disabled={busy}
                value={status ?? detail.status}
                onChange={(e) => setStatus(e.target.value as RequestStatus)}
              >
                {(Object.keys(statusLabels) as RequestStatus[]).map((s) => (
                  <option key={s} value={s}>
                    {t(statusLabels[s])}
                  </option>
                ))}
              </select>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !status || status === detail.status}
                type="submit"
              >
                {t("requests.save_status")}
              </Button>
            </form>} attachments={detail.filesPage.total>0 ? <>{detail.files.map((f) => (
                  <Button
                    key={f.id}
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void act(() => download(f.id))}
                  >
                    <Download className="size-4" />
                    {f.name}
                  </Button>
                ))}
                <Pager
                  stack={filePages}
                  next={detail.filesPage.nextCursor}
                  change={setFilePages}
                /></> : null}
            conversation={<>{detail.messages.map((m) => (
                <div key={m.id} className="space-y-1">
                  <div className="flex gap-3 text-sm">
                    <strong>
                      {t(
                        m.from === "client"
                          ? "requests.client"
                          : "requests.firm",
                      )}
                    </strong>
                    <time className="text-muted-foreground">
                      {new Date(m.at).toLocaleString()}
                    </time>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm">
                    {m.text}
                  </p>
                </div>
              ))}
              <Pager
                stack={messagePages}
                next={detail.messagesPage.nextCursor}
                change={setMessagePages}
              />
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(send);
                }}
              >
                <Textarea
                  aria-label={t("requests.reply")}
                  placeholder={t("requests.reply")}
                  maxLength={16384}
                  disabled={busy}
                  value={reply}
                  onChange={(e) => {
                    setReply(e.target.value);
                    retryKey.current = crypto.randomUUID();
                  }}
                />
                <Button type="submit" disabled={busy || !reply.trim()}>
                  <Send className="size-4" />
                  {t("requests.send")}
                </Button>
              </form></>} />

          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </article>
    </main>
  );
}
