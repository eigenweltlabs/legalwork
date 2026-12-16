import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import type { ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  MessagesSquare,
  Search,
  Inbox,
  UserRound,
  CircleDashed,
} from "lucide-react";
import "./requests-view.css";

export const requestStates = ["new", "in_progress", "waiting", "done"] as const;
type Status = (typeof requestStates)[number];
type Row = {
  id: string;
  subject: string;
  server: string;
  serverTitle: string;
  assignee?: string | null;
  client?: string | null;
  clientName?: string | null;
  submitter?: string | null;
  submitterName?: string | null;
  status: Status;
  createdAt: string;
};
type Labels = {
  title: string;
  summary: string;
  total: string;
  states: Record<Status, string>;
  search: string;
  refresh: string;
  columns: string[];
  noClient: string;
  guest: string;
  unavailable: string;
  chat: string;
  empty: string;
  next: string;
  previous: string;
  range: (first: number, last: number, total: number) => string;
};
export function RequestPill({ state, label }: { state: Status; label: string }) {
  return (
    <span className="rq-pill" data-state={state}>
      <i aria-hidden />
      {label}
    </span>
  );
}
export function RequestPerson({
  assigned,
  label,
  name,
}: {
  assigned: boolean;
  label: string;
  name?: string | null;
}) {
  const initials = name
    ?.trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => s[0])
    .filter((_, i, a) => !i || i === a.length - 1)
    .join("")
    .toUpperCase();
  return (
    <span className="rq-person">
      {assigned ? (
        initials ? (
          <i aria-hidden>{initials}</i>
        ) : (
          <UserRound aria-hidden />
        )
      ) : (
        <CircleDashed aria-hidden />
      )}
      {label}
    </span>
  );
}
export function serverLabels(servers: { slug: string; title: string }[]) {
  const counts = new Map<string, number>();
  for (const s of servers) counts.set(s.title, (counts.get(s.title) ?? 0) + 1);
  return new Map(
    servers.map((s) => [s.slug, counts.get(s.title)! > 1 ? s.title + " (" + s.slug + ")" : s.title]),
  );
}
export function RequestsInboxView({
  labels,
  rows,
  counts,
  servers,
  total,
  page,
  busy,
  search,
  onSearch,
  filters,
  onRefresh,
  onPage,
  link,
  assignee,
  onChat,
  feedback,
}: {
  labels: Labels;
  rows?: Row[];
  counts?: Record<Status, number>;
  servers: Map<string, string>;
  total?: number;
  page: number;
  busy: boolean;
  search: string;
  onSearch: (s: string) => void;
  filters: ReactNode;
  onRefresh: () => void;
  onPage: (next: number) => void;
  link: (row: Row) => ReactNode;
  assignee: (row: Row) => ReactNode;
  onChat: (server: string, id: string) => void;
  feedback?: ReactNode;
}) {
  const { states } = labels;
  return (
    <section className="rq-view" aria-label={labels.title}>
      <h1>{labels.title}</h1>
      <dl className="rq-counts" aria-label={labels.summary}>
        {(["total", ...requestStates] as const).map((s) => (
          <div key={s}>
            <dt>{s === "total" ? labels.total : states[s]}</dt>
            <dd>{(s === "total" ? total : counts?.[s]) ?? "…"}</dd>
          </div>
        ))}
      </dl>
      <div className="rq-toolbar">
        <label className="rq-search">
          <Search aria-hidden />
          <Input
            type="search"
            aria-label={labels.search}
            placeholder={labels.search}
            value={search}
            maxLength={256}
            onChange={(e) => onSearch(e.target.value)}
          />
        </label>
        {filters}
        <Button variant="ghost" size="icon"
          type="button"
          className="rq-icon"
          title={labels.refresh}
          aria-label={labels.refresh}
          disabled={busy}
          onClick={onRefresh}
        >
          <RefreshCw />
        </Button>
      </div>
      {feedback}
      {rows &&
        (rows.length ? (
          <div className="rq-scroll">
            <Table aria-label={labels.title}>
              <TableHeader>
                <TableRow>
                  {labels.columns.map((s) => (
                    <TableHead key={s} scope="col">
                      {s}
                    </TableHead>
                  ))}
                  <TableHead scope="col">
                    <span className="sr-only">{labels.chat}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.server + ":" + r.id}>
                    <TableCell>{link(r)}</TableCell>
                    <TableCell>{servers.get(r.server) ?? r.serverTitle}</TableCell>
                    <TableCell>{r.clientName || (r.client ? labels.unavailable : labels.noClient)}</TableCell>
                    <TableCell>{r.submitterName || (r.submitter ? labels.unavailable : labels.guest)}</TableCell>
                    <TableCell>{assignee(r)}</TableCell>
                    <TableCell>
                      <RequestPill state={r.status} label={states[r.status]} />
                    </TableCell>
                    <TableCell>
                      <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleDateString()}</time>
                    </TableCell>
                    <TableCell>
                      <Button variant="ghost" size="icon"
                        className="rq-icon"
                        title={labels.chat}
                        aria-label={labels.chat + " · " + r.subject}
                        onClick={() => onChat(r.server, r.id)}
                      >
                        <MessagesSquare />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          <div className="rq-empty">
            <Inbox aria-hidden />
            {labels.empty}
          </div>
        ))}
      {total !== undefined && total > 25 && (
        <nav aria-label={labels.title} className="rq-pages">
          <span role="status">
            {labels.range(page * 25 + 1, Math.min((page + 1) * 25, total), total)}
          </span>
          <div>
            <Button variant="ghost" size="icon"
              className="rq-icon"
              title={labels.previous}
              aria-label={labels.previous}
              disabled={busy || page <= 0}
              onClick={() => onPage(page - 1)}
            >
              <ChevronLeft />
            </Button>
            <Button variant="ghost" size="icon"
              className="rq-icon"
              title={labels.next}
              aria-label={labels.next}
              disabled={busy || (page + 1) * 25 >= total}
              onClick={() => onPage(page + 1)}
            >
              <ChevronRight />
            </Button>
          </div>
        </nav>
      )}
    </section>
  );
}
export function RequestHeading({
  title,
  server,
  status,
  statusLabel,
  createdAt,
  onChat,
  chat,
  attribution,
}: {
  attribution?: ReactNode;
  title: string;
  server: string;
  status: Status;
  statusLabel: string;
  createdAt: string;
  onChat: () => void;
  chat: string;
}) {
  return (
    <header className="rq-heading">
      <div>
        <h1>{title}</h1>
        <Button className="rq-chat" onClick={onChat}>
          <MessagesSquare />
          {chat}
        </Button>
      </div>
      <p>
        <RequestPill state={status} label={statusLabel} />
        <span>{server}</span>
        <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>
      </p>
      {attribution}
    </header>
  );
}

export function RequestSections({
  fields,
  question,
  labels,
  answer,
  status,
  attachments,
  conversation,
  management,
}: {
  fields: Record<string, unknown>;
  question?: string | null;
  labels: { submission: string; files: string; conversation: string };
  answer: (v: unknown) => string;
  status: ReactNode;
  attachments?: ReactNode;
  conversation: ReactNode;
  management?: ReactNode;
}) {
  return (
    <div className="rq-sections">
      <section className="rq-submission">
        <h2>{labels.submission}</h2>
        {question && <p>{question}</p>}
        <dl>
          {Object.entries(fields).map(([key, v]) => (
            <div key={key}>
              <dt>{key.replaceAll("_", " ")}</dt>
              <dd>{answer(v)}</dd>
            </div>
          ))}
        </dl>
      </section>
      <div className="rq-status-control">{status}</div>
      {attachments && (
        <section>
          <h2>{labels.files}</h2>
          {attachments}
        </section>
      )}
      <section className="rq-conversation">
        <h2>{labels.conversation}</h2>
        {conversation}
      </section>
      {management}
    </div>
  );
}
