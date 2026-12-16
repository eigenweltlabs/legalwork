import { useEffect, useMemo, useState } from "react";
import { matchesSearch } from "@legalwork/types/search";
import { desktopBridge } from "@/app/lib/desktop";
import { createLegalworkServerClient } from "@/app/lib/legalwork-server";
import { readPersistedHiddenWorkspaceIds } from "../domains/settings/state/hidden-template-workspaces";
import { resolveLegalworkConnection } from "../shell/legalwork-connection";
import { rankSearchResults } from "../shell/search-ranking";
import { projectMatches, searchLauncher, visibleProjects, type Filter, type SearchUpdate } from "./launcher-search";

async function connect() {
  const { normalizedBaseUrl: baseUrl, resolvedToken: token, resolvedHostToken: hostToken } = await resolveLegalworkConnection();
  if (!baseUrl || !token) throw new Error("No desktop connection");
  const client = createLegalworkServerClient({ baseUrl, token, hostToken });
  const list = await client.listWorkspaces();
  const projects = visibleProjects(list.items, new Set(readPersistedHiddenWorkspaceIds()));
  return { client, projects, names: new Map(projects.map(project => [project.id, project.title])) };
}

type Recording = { id: string; title: string };
type Results = SearchUpdate & { filter: Filter; query: string };

export function useLauncherSearch(filter: Filter, query: string) {
  const [connection, setConnection] = useState<Awaited<ReturnType<typeof connect>> | null>(null);
  const [offline, setOffline] = useState(false);
  const [results, setResults] = useState<Results | null>(null);
  const [recordings, setRecordings] = useState<Recording[] | null>(null);
  const [recordingError, setRecordingError] = useState(false);
  const searchContents = query.length >= 2 && filter !== "projects" && filter !== "recordings";
  const searchRecordings = filter === "recordings" || (filter === "all" && query.length >= 2);

  useEffect(() => {
    let active = true;
    void connect().then(value => { if (active) setConnection(value); }, () => { if (active) setOffline(true); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!connection || !searchRecordings || recordings || recordingError) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void desktopBridge.audioRecordingsList().then(items => {
        if (active) setRecordings(items.filter(item => !item.ephemeral).map(({ id, title }) => ({ id, title })));
      }, () => { if (active) setRecordingError(true); });
    }, 220);
    return () => { active = false; window.clearTimeout(timer); };
  }, [connection, searchRecordings, recordings, recordingError]);

  useEffect(() => {
    setResults(null);
    if (!connection || !searchContents) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchLauncher(connection.client.searchContents, connection.projects, filter, query, controller.signal,
        update => setResults({ ...update, filter, query }));
    }, 220);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [connection, filter, query, searchContents]);

  const current = results?.filter === filter && results.query === query ? results : null;
  const items = useMemo(() => {
    const projects = connection && (filter === "projects" || (filter === "all" && query))
      ? projectMatches(connection.projects, query) : [];
    return rankSearchResults(projects.concat(current?.items ?? []), query).slice(0, 40);
  }, [connection, current, filter, query]);
  return {
    server: connection?.client.baseUrl, names: connection?.names, items, offline,
    recordings: searchRecordings ? recordings?.filter(item => !query || matchesSearch(item.title, query)).slice(0, 20) ?? [] : [],
    pending: !offline && (!connection || (searchContents && (current?.pending ?? true)) || (searchRecordings && !recordings && !recordingError)),
    partial: current?.partial || (searchRecordings && recordingError),
  };
}
