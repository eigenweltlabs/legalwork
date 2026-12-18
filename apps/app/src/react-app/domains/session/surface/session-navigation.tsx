import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, LoaderCircle, Search, X } from "lucide-react";
import type { UIMessage } from "ai";
import { t } from "@/i18n";
import { useSearchNavigation } from "@/react-app/shell/search-navigation";
import { chatPattern, createChatMatcher, renderedHits, scanHistory, searchRows, type ChatHit, type ChatPattern, type SearchRow } from "./find-in-chat";
import type { useSessionHistory } from "./use-session-history";
import { revealTranscriptMessage } from "@/components/chat/virtual-transcript";
import { TurnRail } from "./turn-rail";
import "./session-navigation.css";

type Props = {
  container: RefObject<HTMLDivElement | null>;
  sessionId: string;
  workspaceId: string;
  messages: UIMessage[];
  live: UIMessage[];
  olderCursor?: string;
  ready: boolean;
  history: Pick<ReturnType<typeof useSessionHistory>, "readPage" | "showPage">;
  pauseFollow: () => void;
  jumpToMessage: (id: string) => boolean;
};

type Request = { query: string; messageId?: string };

export function SessionNavigation(props: Props) {
  const target = useSearchNavigation(state => state.target);
  const [request, setRequest] = useState<Request | null>(null);
  const [revision, setRevision] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const close = useCallback(() => {
    setRequest(null);
    previousFocus.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (target?.kind !== "sessions" || !target.messageId || target.id !== props.sessionId ||
      target.workspaceId !== props.workspaceId || !props.ready) return;
    setRequest({ query: target.query ?? "", messageId: target.messageId });
    setRevision(value => value + 1);
    useSearchNavigation.getState().setTarget(null);
  }, [target, props.ready, props.sessionId, props.workspaceId]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], .cm-editor, .xterm')) return;
      if (event.key === "Escape" && request) {
        event.preventDefault();
        close();
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      if (input.current) {
        input.current.focus();
        input.current.select();
      } else {
        previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setRequest({ query: "" });
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [request, close]);

  return <>
    <TurnRail container={props.container} messages={props.messages} onJump={id => {
      setRequest(null);
      props.jumpToMessage(id);
    }} />
    {request && <FindBar key={revision} {...props} request={request} input={input} close={close} />}
  </>;
}

function FindBar({ request, container, messages, live, history: { readPage, showPage }, olderCursor,
  ready, input, close, pauseFollow, jumpToMessage }: Props & {
    request: Request; input: RefObject<HTMLInputElement | null>; close: () => void;
  }) {
  const [query, setQuery] = useState(request.query);
  const [targetId, setTargetId] = useState(request.messageId);
  const [selected, select] = useState<ChatHit | null>(request.messageId ? { id: request.messageId, occurrence: 0 } : null);
  const [older, setOlder] = useState<SearchRow[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanFailed, setScanFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const [paint, setPaint] = useState<{ pattern: ChatPattern; ranges: Map<string, Range[]> } | null>(null);
  const positioned = useRef<ChatHit | null>(null);
  const pattern = useMemo(() => chatPattern(query, targetId), [query, targetId]);
  const searching = Boolean(pattern);
  useEffect(() => {
    const frame = requestAnimationFrame(() => { input.current?.focus({ preventScroll: true }); input.current?.select(); });
    return () => cancelAnimationFrame(frame);
  }, [input]);

  useEffect(() => {
    setOlder([]);
    setScanFailed(false);
    setScanning(false);
    if (!searching || !ready || !olderCursor) return;
    const controller = new AbortController();
    setScanning(true);
    void scanHistory(olderCursor, readPage, controller.signal, rows => setOlder(current => [...rows, ...current]))
      .catch(() => { if (!controller.signal.aborted) setScanFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setScanning(false); });
    return () => controller.abort();
  }, [searching, ready, olderCursor, readPage, retry]);

  useLayoutEffect(() => {
    const root = container.current;
    if (!root || !pattern) { setPaint(null); return; }
    let frame = 0;
    const collect = () => setPaint({ pattern, ranges: renderedHits(root, pattern) });
    collect();
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(collect);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [container, pattern]);

  const latest = useMemo(() => searching ? searchRows(live) : [], [searching, live]);
  const rows = useMemo(() => {
    if (!searching) return [];
    const unique = new Map(older.map(row => [row.id, row]));
    for (const row of latest) unique.set(row.id, row);
    return [...unique.values()];
  }, [older, latest, searching]);
  const rendered = paint?.pattern === pattern ? paint.ranges : undefined;
  const match = useMemo(() => pattern && createChatMatcher(pattern), [pattern]);
  const hits = useMemo(() => match && rendered ? match(rows, rendered) : null, [rows, match, rendered]);
  const total = hits?.total ?? 0;
  const index = selected && hits ? hits.indexOf(selected) : -1;
  const active = selected ?? hits?.at(0);
  const id = active?.id;
  const occurrence = active?.occurrence ?? 0;
  const range = id ? rendered?.get(id)?.[occurrence] : undefined;
  const row = id ? rows.find(item => item.id === id) : undefined;
  const mounted = messages.some(message => message.id === id);

  useEffect(() => {
    if (!selected && id) select({ id, occurrence });
  }, [id, occurrence, selected]);

  useLayoutEffect(() => {
    if (!rendered || typeof Highlight === "undefined" || !globalThis.CSS?.highlights) return;
    const all = new Highlight();
    for (const ranges of rendered.values()) for (const match of ranges) if (match !== range) all.add(match);
    CSS.highlights.set("lw-chat-hit", all);
    if (range) CSS.highlights.set("lw-chat-active", new Highlight(range));
    return () => { CSS.highlights.delete("lw-chat-hit"); CSS.highlights.delete("lw-chat-active"); };
  }, [pattern, rendered, range]);

  // A page is fetched at most once per jump. Scanning more pages or streaming
  // a reply must never pull the reader back to an already visited match.
  function alreadyPositioned() {
    return positioned.current?.id === id && positioned.current?.occurrence === occurrence;
  }
  const cursor = row?.cursor;
  const indexed = Boolean(row);
  useEffect(() => {
    if (!selected || !id || !indexed || mounted || alreadyPositioned()) return;
    const controller = new AbortController();
    const load = async () => {
      const page = cursor ? await readPage(cursor, controller.signal) : undefined;
      if (controller.signal.aborted) return;
      if (page && !page.messages.some(message => message.id === id)) { setUnavailable(true); return; }
      pauseFollow();
      showPage(page);
    };
    void load().catch(() => { if (!controller.signal.aborted) setUnavailable(true); });
    return () => controller.abort();
  }, [selected, id, occurrence, indexed, mounted, cursor, readPage, showPage, pauseFollow]);

  useEffect(() => {
    if (!selected || !id || !mounted || !rendered || alreadyPositioned()) return;
    const frame = requestAnimationFrame(() => {
      const root = container.current;
      if (!root) return;
      if (!range || !root.contains(range.startContainer)) {
        // Virtual rows mount after the virtualizer scrolls. Its DOM mutation
        // triggers a fresh range collection and precise alignment.
        if (!rendered.has(id) && revealTranscriptMessage(root, id)) {
          pauseFollow();
          return;
        }
        jumpToMessage(id);
        setUnavailable(true);
        return;
      }
      pauseFollow();
      const bounds = range.getBoundingClientRect();
      root.scrollTop += bounds.top - root.getBoundingClientRect().top - (root.clientHeight - bounds.height) / 2;
      positioned.current = { id, occurrence };
      setUnavailable(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [selected, id, occurrence, range, rendered, mounted, container, jumpToMessage, pauseFollow]);

  function move(delta: number) {
    if (!hits || !total) return;
    positioned.current = null;
    setUnavailable(false);
    const next = index < 0 ? (delta > 0 ? 0 : total - 1) : (index + delta + total) % total;
    select(hits.at(next));
  }

  return <div role="search" aria-keyshortcuts="Control+f Meta+f" aria-label={t("session.find")} className="lw-chat-find absolute right-3 top-2 z-30 rounded-xl border border-border bg-popover text-popover-foreground shadow-md">
    <div className="flex items-center gap-1 px-2 py-1.5">
      <Search className="mx-1 size-4 shrink-0 text-muted-foreground" />
      <input ref={input} type="text" autoComplete="off" spellCheck={false} aria-label={t("session.find")} placeholder={t("session.find")}
        className="min-w-0 flex-1 bg-transparent text-sm outline-none" value={query}
        onChange={event => {
          positioned.current = null;
          setUnavailable(false);
          setTargetId(undefined);
          select(null);
          setQuery(event.target.value);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
          if (event.key !== "Enter" && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          move(event.key === "ArrowUp" || event.shiftKey ? -1 : 1);
        }} />
      {scanning && <LoaderCircle aria-label={t("content_search.searching")} className="size-3 animate-spin" />}
      <span role="status" className="whitespace-nowrap px-1 text-xs tabular-nums text-muted-foreground">{pattern && `${index + 1}/${total}`}</span>
      <button type="button" disabled={!total} aria-label={t("session.find_previous")} onClick={() => move(-1)}><ChevronUp /></button>
      <button type="button" disabled={!total} aria-label={t("session.find_next")} onClick={() => move(1)}><ChevronDown /></button>
      <button type="button" aria-label={t("common.close")} onClick={close}><X /></button>
    </div>
    {scanFailed ? <button className="px-3 pb-2 text-xs" type="button" onClick={() => setRetry(value => value + 1)}>{t("assistant.history_failed")} · {t("scheduled.retry")}</button>
      : unavailable || (id && !indexed && !scanning && !mounted) ? <p role="status" className="px-3 pb-2 text-xs">{t("content_search.message_unavailable")}</p> : null}
  </div>;
}
