import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { UIMessage } from "ai";
import type { LegalworkServerClient, LegalworkSessionSnapshot } from "@/app/lib/legalwork-server";
import { resolvePagedForkBoundaryId } from "../sync/transcript-reconcile";
import { snapshotToUIMessages } from "../sync/usechat-adapter";
import { getSessionScrollState, useSessionScrollStore } from "./scroll-store";
import { captureHistoryAnchor, restoreHistoryAnchor, nearbyHistoryBatches, historyBatchMessages, liveBelow, HISTORY_BATCH_COUNT, HISTORY_BATCH_SIZE, VIRTUAL_HISTORY_BATCH_COUNT, type HistoryAnchor, type HistoryBatch } from "./history-window";

const ASSISTANT_DAYS_PER_LOAD = 7;
const LOADING_PILL_DELAY_MS = 200;

function batchOf(snapshot: LegalworkSessionSnapshot, date?: string): HistoryBatch {
  return { count: snapshot.messages.length, ...snapshot.historyPage, sessionId: snapshot.session.id, date, messages: snapshotToUIMessages(snapshot) };
}

const windowPages = (input: { virtual?: boolean }) => input.virtual ? VIRTUAL_HISTORY_BATCH_COUNT : HISTORY_BATCH_COUNT;

function includesLatest(batches: HistoryBatch[], live: UIMessage[], sessionId: string) {
  const latest = live.at(-1);
  const tail = batches.at(-1);
  return Boolean(latest && tail?.sessionId === sessionId && tail.messages.some(message => message.id === latest.id));
}

/** The window ends where the live messages start: they continue below it. */
function reachesAssistantToday(batches: HistoryBatch[], live: UIMessage[], sessionId: string) {
  const tail = batches.at(-1);
  if (tail?.sessionId !== sessionId) return false;
  if (tail.messages.length === 0) return true;
  const liveIds = new Set(live.map(message => message.id));
  return tail.messages.some(message => liveIds.has(message.id));
}

/** Frozen pages while reading history; live messages continue in their small shared cache. */
export function useSessionHistory(input: {
  client: LegalworkServerClient; workspaceId: string; sessionId: string;
  snapshot: LegalworkSessionSnapshot | null; live: UIMessage[]; containerRef: RefObject<HTMLDivElement | null>;
  assistantDate?: string;
  dailyHistory?: LegalworkServerClient["mainAssistantHistory"];
  /** Load earlier days up front so the transcript is scrollable as soon as it opens. */
  preload?: boolean;
  /**
   * The transcript renders only nearby rows and keeps the view in place
   * itself when pages are added above. It keeps more pages, and live
   * messages continue below loaded history instead of resetting it.
   */
  virtual?: boolean;
}) {
  const scope = `${input.client.baseUrl}:${input.workspaceId}:${input.sessionId}`;
  const [state, setState] = useState<{ scope: string; batches: HistoryBatch[]; initialView?: HistoryBatch[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<"older" | "newer" | null>(null);
  const [latestRevision, setLatestRevision] = useState(0);
  const pages = state?.scope === scope ? state.batches : null;
  const batches = pages && (state?.initialView ?? pages);
  const current = useRef({ input, batches, pages, scope });
  current.current = { input, batches, pages, scope };
  const pending = useRef<AbortController | null>(null);
  const anchor = useRef<HistoryAnchor | null>(null);
  // Distance from the bottom, kept when older pages are prepended above a
  // view with no message in sight (e.g. an empty new assistant day).
  const bottomOffset = useRef<number | null>(null);
  const adjusting = useRef(false);
  const latestReady = useRef<(() => void) | null>(null);
  // Window edges already probed and found to have nothing older.
  const startReached = useRef(new Set<string>());
  // The view was following the live tail when history was inserted above it.
  const following = useRef(false);

  const revertId = input.snapshot?.session.revert?.messageID;
  useEffect(() => () => { pending.current?.abort(); pending.current = null; latestReady.current = null; }, [scope, revertId]);
  useEffect(() => { setState(null); setLoading(false); setError(null); startReached.current.clear(); }, [scope, revertId]);

  const replace = useCallback((next: HistoryBatch[], prepended = false) => {
    const { input, scope } = current.current;
    const container = input.containerRef.current;
    if (container) {
      adjusting.current = true;
      anchor.current = input.virtual ? null : captureHistoryAnchor(container, new Set(next.flatMap(batch => batch.messages.map(message => message.id))));
      bottomOffset.current = prepended && !input.virtual ? container.scrollHeight - container.scrollTop : null;
      container.style.overflowAnchor = "none";
      // History loading above the live tail must not stop the view following it.
      following.current = Boolean(input.assistantDate) && reachesAssistantToday(next, input.live, input.sessionId) &&
        getSessionScrollState(useSessionScrollStore.getState().sessions, input.sessionId).mode === "stickyBottom";
      if (!following.current) useSessionScrollStore.getState().setManualScroll(input.sessionId, container.scrollTop, null);
    }
    setState({ scope, batches: next });
  }, []);

  useLayoutEffect(() => {
    const container = input.containerRef.current;
    if (!container || !adjusting.current) return;
    adjusting.current = false;
    if (following.current) container.scrollTop = container.scrollHeight;
    else if (anchor.current) restoreHistoryAnchor(container, anchor.current);
    else if (bottomOffset.current !== null) container.scrollTop = container.scrollHeight - bottomOffset.current;
    anchor.current = null;
    bottomOffset.current = null;
    if (!following.current) useSessionScrollStore.getState().setManualScroll(input.sessionId, container.scrollTop, null);
    container.style.overflowAnchor = following.current ? "none" : "auto";
    following.current = false;
  }, [batches, input.containerRef, input.sessionId]);

  const latest = useCallback((onReady: () => void) => {
    pending.current?.abort(); pending.current = null;
    anchor.current = null;
    bottomOffset.current = null;
    adjusting.current = false;
    latestReady.current = onReady;
    current.current.batches = null;
    current.current.pages = null;
    setState(null); setLoading(false); setError(null);
    setLatestRevision(revision => revision + 1);
  }, []);

  useLayoutEffect(() => {
    if (batches || !latestReady.current) return;
    latestReady.current();
    latestReady.current = null;
  }, [batches, latestRevision]);

  const load = useCallback(async (direction: "older" | "newer") => {
    const { input, pages, scope } = current.current;
    if (latestReady.current || pending.current || !input.snapshot?.historyPage) return;
    const existing = pages ?? [batchOf(input.snapshot, input.assistantDate)];
    // Native cursors can point past the end. The live tail already tells us
    // that this window contains the newest message, so no probe is needed.
    if (direction === "newer" && (includesLatest(existing, input.live, input.sessionId) || (input.virtual && reachesAssistantToday(existing, input.live, input.sessionId)))) return;
    if (direction === "newer" && input.assistantDate && reachesAssistantToday(existing, input.live, input.sessionId)) return;
    const edge = direction === "older" ? existing[0] : existing.at(-1);
    if (!edge) return;
    const edgeSessionId = edge.sessionId ?? input.sessionId;
    const startKey = `${edgeSessionId}:${edge.messages[0]?.id ?? ""}`;
    if (direction === "older" && startReached.current.has(startKey)) return;
    let cursor = direction === "older" ? edge.olderCursor : edge.newerCursor;
    if (!cursor && !input.assistantDate) return;
    let sessionId = edgeSessionId;
    let date = edge.date;
    let order = edge.order ?? "desc";
    const controller = new AbortController(); pending.current = controller;
    const stale = () => controller.signal.aborted || scope !== current.current.scope;
    setError(null);
    // Most loads land within a frame or two; only a slow one shows the pill.
    const pill = setTimeout(() => { if (pending.current === controller) setLoading(true); }, LOADING_PILL_DELAY_MS);
    try {
      const seen = new Set<string>();
      while (true) {
        // Continue inside the current day or chat while it has a cursor.
        if (cursor) {
          const key = `${sessionId}:${order}:${cursor}`;
          if (seen.has(key)) throw new Error("Repeated history cursor");
          seen.add(key);
          const result = (await input.client.getSessionSnapshot(input.workspaceId, sessionId, {
            page: true, cursor, pageOrder: order, limit: HISTORY_BATCH_SIZE, fileReferences: true, signal: controller.signal,
          })).item;
          if (stale()) return;
          const page = batchOf(result, date);
          if (page.count > 0) {
            if (page.messages.length > 0) { replace(nearbyHistoryBatches(existing, page, direction, windowPages(input)), direction === "older"); return; }
            cursor = direction === "older" ? page.olderCursor : page.newerCursor;
            if (cursor) continue;
          }
        }
        // Assistant days: fetch several adjacent days at once and insert them
        // in one update, so short days do not each cost a load and a re-anchor.
        if (input.assistantDate && date) {
          const today = input.assistantDate;
          const days = (await (input.dailyHistory ?? input.client.mainAssistantHistory)(direction === "older" ? date : undefined, ASSISTANT_DAYS_PER_LOAD, direction === "newer" ? date : undefined))
            .days.filter(day => day.date <= today);
          if (stale()) return;
          if (days.length > 0) {
            const pageOrder = direction === "older" ? "desc" : "asc";
            const pages = await Promise.all(days.map(async day => batchOf((await input.client.getSessionSnapshot(input.workspaceId, day.sessionId, {
              page: true, pageOrder, limit: HISTORY_BATCH_SIZE, fileReferences: true, signal: controller.signal,
            })).item, day.date)));
            if (stale()) return;
            const loaded: HistoryBatch[] = [];
            let total = 0;
            for (const page of pages) {
              if (page.messages.length === 0) continue;
              loaded.push(page);
              total += page.messages.length;
              // A full page may continue that day: it must stay the window edge.
              if (page.messages.length >= HISTORY_BATCH_SIZE || total >= HISTORY_BATCH_SIZE) break;
            }
            if (loaded.length > 0) {
              replace(nearbyHistoryBatches(existing, direction === "older" ? loaded.reverse() : loaded, direction), direction === "older");
              return;
            }
            const last = days.at(-1)!;
            sessionId = last.sessionId; date = last.date; cursor = undefined; order = pageOrder;
            continue;
          }
        }
        if (direction === "newer") {
          const snapshot = current.current.input.snapshot;
          // Assistant days stay one continuous scroll: an empty today joins
          // the window below the older days instead of dropping them.
          if (snapshot && input.assistantDate) { replace(nearbyHistoryBatches(existing, batchOf(snapshot, input.assistantDate), "newer")); return; }
          if (snapshot) replace([batchOf(snapshot, input.assistantDate)]);
          setState(null);
        } else {
          // Nothing older: remember it instead of re-rendering and re-anchoring.
          startReached.current.add(startKey);
        }
        return;
      }
    } catch {
      if (!controller.signal.aborted) setError(direction);
    } finally {
      clearTimeout(pill);
      if (pending.current === controller) { pending.current = null; setLoading(false); }
    }
  }, [replace]);

  const onScroll = useCallback(() => {
    const { input, batches, scope } = current.current;
    const container = input.containerRef.current;
    if (latestReady.current || !container || !input.snapshot?.historyPage) return;
    const atLatest = batches && (includesLatest(batches, input.live, input.sessionId) || (input.virtual && reachesAssistantToday(batches, input.live, input.sessionId)));
    const atBottom = container.scrollHeight - container.clientHeight - container.scrollTop <= 8;
    // A regular chat returns to its live tail at the bottom. Assistant days
    // stay loaded as one continuous scroll.
    if (atLatest && atBottom && !input.assistantDate) return true;
    const manual = getSessionScrollState(useSessionScrollStore.getState().sessions, input.sessionId).mode === "manual";
    if (!batches && manual) {
      // The engine page counts hidden messages, so switching to it can
      // remove rows above the reader and clamp scrollTop back to the end.
      // Freeze the ordered rows already on screen. Page against the real
      // snapshot so overlapping cached rows never follow a fetched page.
      const page = batchOf(input.snapshot, input.assistantDate);
      const initialView = input.virtual && !input.assistantDate ? [{ ...page, messages: input.live }] : undefined;
      setState({ scope, batches: [page], initialView });
    }
    // A window that ends in today's live messages scrolls like a live chat:
    // the scroll controller decides whether the view follows new messages.
    // Any other window is history, where its bottom is not the latest message.
    const endsLive = Boolean(input.assistantDate && batches && reachesAssistantToday(batches, input.live, input.sessionId));
    if (batches && !endsLive) useSessionScrollStore.getState().setManualScroll(input.sessionId, container.scrollTop, null);
    // Assistant days load a screen ahead so they are in place before the edge is reached.
    const ahead = input.assistantDate ? Math.max(240, container.clientHeight) : 240;
    if (container.scrollTop < ahead && manual) void load("older");
    else if (batches && !atLatest && container.scrollHeight - container.clientHeight - container.scrollTop < ahead) void load("newer");
  }, [load]);

  // Fill the assistant transcript with earlier days as soon as it opens, so
  // it never sits as a few messages above an empty screen and scrolling up
  // does not wait on a load. Stops once it is a few screens tall, holds a
  // page of messages, or the history is exhausted.
  const preload = Boolean(input.preload && input.assistantDate && input.snapshot?.historyPage);
  useEffect(() => {
    const container = input.containerRef.current;
    if (!preload || !container) return;
    const loaded = (batches ?? []).reduce((count, batch) => count + batch.messages.length, 0);
    if (loaded >= HISTORY_BATCH_SIZE || container.scrollHeight >= container.clientHeight * 3) return;
    void load("older");
  }, [preload, batches, scope, load, input.containerRef]);

  const find = useCallback(async (messageId: string) => {
    const { input, scope } = current.current;
    if (!input.snapshot) return false;
    pending.current?.abort();
    const controller = new AbortController(); pending.current = controller;
    setLoading(true); setError(null);
    let pages = [batchOf(input.snapshot, input.assistantDate)];
    const seen = new Set<string>();
    try {
      while (!pages.some(page => page.messages.some(message => message.id === messageId))) {
        const cursor = pages[0]?.olderCursor;
        if (!cursor || seen.has(cursor)) return false;
        seen.add(cursor);
        const snapshot = (await input.client.getSessionSnapshot(input.workspaceId, input.sessionId, {
          page: true, cursor, limit: HISTORY_BATCH_SIZE, fileReferences: true, signal: controller.signal,
        })).item;
        if (controller.signal.aborted || scope !== current.current.scope) return false;
        const page = batchOf(snapshot, input.assistantDate);
        if (page.count === 0) return false;
        pages = nearbyHistoryBatches(pages, page, "older", windowPages(input));
      }
      replace(pages);
      return true;
    } finally {
      if (pending.current === controller) { pending.current = null; setLoading(false); }
    }
  }, [replace]);

  const forkBoundary = useCallback(async (messageId: string) => {
    const { input, batches, scope } = current.current;
    const tail = batches?.at(-1) ?? (input.snapshot ? batchOf(input.snapshot) : undefined);
    let cursor = tail?.newerCursor;
    const seen = new Set<string>();
    return resolvePagedForkBoundaryId(batches ? historyBatchMessages(batches, input.live) : input.live, messageId, async () => {
      if (!cursor) return null;
      if (seen.has(cursor)) throw new Error("Repeated history cursor");
      seen.add(cursor);
      const snapshot = (await input.client.getSessionSnapshot(input.workspaceId, input.sessionId, {
        page: true, cursor, pageOrder: tail?.order, limit: HISTORY_BATCH_SIZE, fileReferences: true,
      })).item;
      if (scope !== current.current.scope) throw new Error("Chat changed while branching");
      cursor = snapshot.historyPage?.newerCursor;
      return snapshot.historyPage?.count === 0 ? null : snapshotToUIMessages(snapshot);
    });
  }, []);

  const messages = useMemo(() => {
    if (!batches) return input.live;
    // Today's new messages keep arriving below loaded past days, and a
    // virtual chat's new messages below its loaded history.
    const liveTail = (input.assistantDate || input.virtual) && reachesAssistantToday(batches, input.live, input.sessionId) ? [{ count: input.live.length, messages: liveBelow(batches, input.live) }] : [];
    return historyBatchMessages([...batches, ...liveTail], input.live);
  }, [batches, input.live, input.assistantDate, input.virtual, input.sessionId]);
  const sections = useMemo(() => {
    const sections: { sessionId: string; date?: string; messages: UIMessage[] }[] = [];
    for (const batch of batches ?? []) {
      const sessionId = batch.sessionId ?? input.sessionId;
      let section = sections.at(-1);
      if (!section || section.sessionId !== sessionId) {
        section = { sessionId, date: batch.date, messages: [] }; sections.push(section);
      }
      section.messages.push(...historyBatchMessages([batch], input.live));
    }
    return sections;
  }, [batches, input.live, input.sessionId]);
  // The loaded window already ends in today's live messages: jumping to the latest is only a scroll.
  const endsLive = Boolean(input.assistantDate) && (!batches || reachesAssistantToday(batches, input.live, input.sessionId));
  return { messages, sections, loading, error, retry: () => error && void load(error), onScroll, load, latest, find, forkBoundary, browsing: Boolean(batches), endsLive };
}
