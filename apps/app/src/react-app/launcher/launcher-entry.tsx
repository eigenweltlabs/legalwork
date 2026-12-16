/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Calculator, Calendar, Clock, CornerDownLeft, FileText, Folder, Home, ListTodo, MessageSquare,
  Mic, Pin, PinOff, RotateCcw, Search, Settings, Sparkles, X, type LucideIcon,
} from "lucide-react";
import { matchesSearch } from "@legalwork/types/search";
import type { LauncherAction, LauncherPanelState } from "@legalwork/types/desktop-ipc";
import { desktopBridge } from "@/app/lib/desktop";
import { getDisplaySessionTitle } from "@/app/lib/session-title";
import { bootstrapTheme } from "@/app/theme";
import { isMacPlatform } from "@/app/utils";
import { initLocale, t } from "@/i18n";
import { calculate } from "./launcher-calculator";
import { parseQuery, type Filter } from "./launcher-search";
import { useLauncherSearch } from "./use-launcher-search";
import "@/app/index.css";
import "./launcher.css";

const filters: Filter[] = ["all", "projects", "files", "sessions", "tasks", "recordings"];
const icons = { projects: Folder, files: FileText, sessions: MessageSquare, tasks: ListTodo };
type Row = { key: string; title: string; detail?: string; icon: LucideIcon; action: LauncherAction | { kind: "copy"; value: string } };
const control = desktopBridge.launcherControl;

function Panel({ state }: { state: LauncherPanelState }) {
  const input = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const [text, setText] = useState("");
  const [scope, setScope] = useState<Filter>("all");
  const [selection, setSelection] = useState("");
  const [failed, setFailed] = useState(false);
  const { query, filter } = parseQuery(text, scope);
  const calculation = filter === "all" ? calculate(query) : null;
  const search = useLauncherSearch(filter, calculation ? "" : query);
  const names = {
    all: t("content_search.all"), sessions: t("content_search.sessions"), projects: t("content_search.projects"),
    files: t("content_search.files"), tasks: t("content_search.tasks"), recordings: t("launcher.recordings"),
  };
  const pages: Row[] = [
    { key: "home", icon: Home, title: t("home.nav_label"), action: { kind: "page", page: "home" } },
    { key: "projects", icon: Folder, title: names.projects, action: { kind: "page", page: "projects" } },
    { key: "tasks", icon: ListTodo, title: names.tasks, action: { kind: "page", page: "tasks" } },
    { key: "recorder", icon: Mic, title: t("recorder.nav_label"), action: { kind: "page", page: "recorder" } },
    { key: "calendar", icon: Calendar, title: t("calendar.title"), action: { kind: "page", page: "calendar" } },
    { key: "time", icon: Clock, title: t("timesheets.workspace_title"), action: { kind: "page", page: "time" } },
    { key: "settings", icon: Settings, title: t("status.settings"), action: { kind: "page", page: "settings" } },
  ];
  const assistant: Row = {
    key: "assistant", icon: Sparkles, title: query ? t("launcher.draft") : t("assistant.title"),
    action: { kind: "assistant", question: query },
  };
  const rows: Row[] = [];
  if (calculation?.value) {
    rows.push({ key: "copy", icon: Calculator, title: calculation.value, detail: t("common.copy"),
      action: { kind: "copy", value: calculation.value } });
  } else if (!calculation) {
    for (const result of search.items) {
      rows.push({
        key: JSON.stringify([result.kind, result.workspaceId, result.id, result.messageId]),
        title: result.kind === "sessions" ? getDisplaySessionTitle(result.title) : result.title,
        detail: [names[result.kind], result.kind !== "projects" && search.names?.get(result.workspaceId), result.excerpt].filter(Boolean).join(" · "),
        icon: icons[result.kind], action: { kind: "result", result },
      });
    }
    for (const recording of search.recordings) {
      rows.push({ key: "recording:" + recording.id, icon: Mic, title: recording.title, detail: names.recordings,
        action: { kind: "recording", id: recording.id } });
    }
    if (filter === "all") {
      rows.push(...pages.filter(row => !query || matchesSearch(row.title, query)));
      rows.push(assistant);
    }
  }

  const index = Math.max(0, rows.findIndex(row => row.key === selection));
  useEffect(() => { selected.current?.scrollIntoView({ block: "nearest" }); }, [index, selection]);
  useEffect(() => {
    const focus = () => input.current?.focus();
    focus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);

  async function activate(row?: Row) {
    if (!row) return;
    try {
      if (row.action.kind === "copy") {
        await navigator.clipboard.writeText(row.action.value);
        await control("hide");
      } else if (search.server) {
        await desktopBridge.launcherOpen(row.action, search.server);
      }
    } catch { setFailed(true); }
  }
  function changeFilter(next: Filter) {
    setText(query);
    setScope(next);
    setSelection("");
    input.current?.focus();
  }
  const status = failed || search.offline ? t("launcher.unavailable") : search.pending ? t("content_search.searching")
    : search.partial ? t("launcher.partial") : t("launcher.navigate");
  const pin = state.pinned ? t("launcher.unpin") : t("launcher.pin");
  return <main className="launcher-root" onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") void control("hide");
    if (event.target !== input.current) return;
    if (event.key === "Tab") {
      event.preventDefault();
      changeFilter(filters[(filters.indexOf(filter) + (event.shiftKey ? -1 : 1) + filters.length) % filters.length]);
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length) setSelection(rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length].key);
    }
    if (event.key === "Enter") {
      event.preventDefault();
      void activate(event.metaKey || event.ctrlKey ? assistant : rows[index]);
    }
  }}>
    <div className="launcher-panel">
      <div className="launcher-entry">
        <Search size={18} />
        <input ref={input} className="launcher-input" aria-label={t("launcher.title")} autoComplete="off" spellCheck={false}
          role="combobox" aria-controls="launcher-list" aria-expanded="true" aria-activedescendant={rows.length ? "item-" + index : undefined}
          placeholder={t("launcher.placeholder")} value={text}
          onChange={event => { setText(event.target.value); setSelection(""); setFailed(false); }} />
        {state.moved && <button title={t("launcher.reset")} onClick={() => void control("reset")}><RotateCcw size={15} /></button>}
        <button title={pin} aria-pressed={state.pinned} onClick={() => void control(state.pinned ? "unpin" : "pin")}>
          {state.pinned ? <PinOff size={15} /> : <Pin size={15} />}
        </button>
        <button title={t("common.close")} onClick={() => void control("hide")}><X size={16} /></button>
      </div>
      <div className="launcher-filters" aria-label={t("content_search.scope")} role="group">
        {filters.map(item => <button key={item} aria-pressed={item === filter} onClick={() => changeFilter(item)}>{names[item]}</button>)}
      </div>
      <div className="launcher-body" role="listbox" id="launcher-list" aria-label={t("content_search.title")}>
        {rows.map(({ key, title, detail, icon: Icon }, i) =>
          <button key={key} className="launcher-row" id={"item-" + i} ref={i === index ? selected : null} tabIndex={-1}
            role="option" aria-selected={i === index} onClick={() => void activate(rows[i])}>
            <Icon className="launcher-row-icon" />
            <span className="launcher-row-main"><span className="launcher-row-title">{title}</span>
              {detail && <span className="launcher-row-meta">{detail}</span>}</span>
            {i === index && <CornerDownLeft size={14} />}
          </button>)}
        {!rows.length && <div className="launcher-empty">{calculation ? t("launcher.expression")
          : search.pending ? t("content_search.searching") : query.length < 2 ? t("content_search.keep_typing") : t("content_search.no_results")}</div>}
      </div>
      <footer className="launcher-footer">
        <span role="status">{status}</span>
        <button onClick={() => void activate(assistant)}><kbd>{isMacPlatform() ? "⌘" : "Ctrl"} ↵</kbd> {t("launcher.draft")}</button>
      </footer>
    </div>
  </main>;
}

function Launcher() {
  const [state, setState] = useState<LauncherPanelState | null>(null);
  useEffect(() => {
    let received = false;
    function update(next: LauncherPanelState) {
      received = true;
      if (next.visible) initLocale();
      setState(next);
    }
    const unsubscribe = window.__LEGALWORK_ELECTRON__?.onLauncherChanged?.(update);
    void control("state").then(next => { if (!received) update(next); });
    return unsubscribe;
  }, []);
  return state?.visible ? <Panel state={state} /> : null;
}

bootstrapTheme();
const root = document.getElementById("root");
if (root && window.__LEGALWORK_ELECTRON__?.onLauncherChanged) createRoot(root).render(<Launcher />);
