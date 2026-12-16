import { retainSessionInLists } from "../sidebar/session-list-visibility";
/** @jsxImportSource react */
import { create } from "zustand";

import { t } from "../../../../i18n";

export type SessionActivityStatus = "idle" | "thinking" | "responding" | "error" | "compacting" | "waiting";

type SessionMessageRole = "assistant" | "system" | "user";

type SessionActivityRecord = {
  status: SessionActivityStatus;
  runActive: boolean;
  assistantOutput: boolean;
  errorActive: boolean;
  errorMessage: string | null;
  compacting: boolean;
  waitingPermissionIds: string[];
  waitingQuestionIds: string[];
  messageRoles: Record<string, SessionMessageRole>;
  updatedAt: number;
};

type SessionLike = {
  id: string;
  status?: unknown;
  state?: unknown;
  runStatus?: unknown;
};

type SessionActivityStore = {
  recordsByWorkspaceId: Record<string, Record<string, SessionActivityRecord>>;
  statusesByWorkspaceId: Record<string, Record<string, SessionActivityStatus>>;
  getStatus: (workspaceId: string, sessionId: string) => SessionActivityStatus;
  getSessionError: (workspaceId: string, sessionId: string) => string | null;
  seedWorkspaceSessions: (workspaceId: string, sessions: SessionLike[]) => void;
  seedSessionRun: (workspaceId: string, sessionId: string, status: unknown, assistantOutput: boolean) => void;
  setRunStatus: (workspaceId: string, sessionId: string, status: unknown) => void;
  /** Many run statuses in one store update; records whose activity does not change keep their identity. */
  setRunStatuses: (runs: { workspaceId: string; sessionId: string; status: unknown }[]) => void;
  markMessageRole: (workspaceId: string, sessionId: string, messageId: string, role: SessionMessageRole) => void;
  markAssistantOutput: (workspaceId: string, sessionId: string, messageId?: string, options?: { allowUnknownMessageRole?: boolean }) => void;
  setWaitingRequest: (workspaceId: string, sessionId: string, kind: "permission" | "question", requestId: string, waiting: boolean) => void;
  replaceWaitingRequests: (workspaceId: string, sessionId: string, kind: "permission" | "question", requestIds: string[]) => void;
  setError: (workspaceId: string, sessionId: string, message?: string) => void;
  clearError: (workspaceId: string, sessionId: string) => void;
  setCompacting: (workspaceId: string, sessionId: string, compacting: boolean) => void;
  removeSession: (workspaceId: string, sessionId: string) => void;
};

const createRecord = (): SessionActivityRecord => ({
  status: "idle",
  runActive: false,
  assistantOutput: false,
  errorActive: false,
  errorMessage: null,
  compacting: false,
  waitingPermissionIds: [],
  waitingQuestionIds: [],
  messageRoles: {},
  updatedAt: 0,
});

function normalizeRunStatus(status: unknown): "idle" | "running" | "retry" {
  if (typeof status === "string") {
    if (status === "busy" || status === "running") return "running";
    if (status === "retry") return "retry";
    return "idle";
  }

  if (!status || typeof status !== "object") return "idle";
  const type = "type" in status ? status.type : undefined;
  if (type === "busy" || type === "running") return "running";
  if (type === "retry") return "retry";
  return "idle";
}

function sessionRunStatus(session: SessionLike) {
  return session.status ?? session.state ?? session.runStatus;
}

function statusForRecord(record: SessionActivityRecord): SessionActivityStatus {
  if (record.errorActive) return "error";
  if (record.waitingPermissionIds.length > 0 || record.waitingQuestionIds.length > 0) return "waiting";
  if (record.compacting) return "compacting";
  if (!record.runActive) return "idle";
  return record.assistantOutput ? "responding" : "thinking";
}

function updateWorkspaceStatus(
  statusesByWorkspaceId: Record<string, Record<string, SessionActivityStatus>>,
  workspaceId: string,
  sessionId: string,
  status: SessionActivityStatus,
) {
  const current = statusesByWorkspaceId[workspaceId] ?? {};
  if (current[sessionId] === status) return statusesByWorkspaceId;
  return {
    ...statusesByWorkspaceId,
    [workspaceId]: {
      ...current,
      [sessionId]: status,
    },
  };
}

function updateRecord(
  state: Pick<SessionActivityStore, "recordsByWorkspaceId" | "statusesByWorkspaceId">,
  workspaceId: string,
  sessionId: string,
  updater: (record: SessionActivityRecord) => SessionActivityRecord,
) {
  const workspaceRecords = state.recordsByWorkspaceId[workspaceId] ?? {};
  const nextRecord = updater(workspaceRecords[sessionId] ?? createRecord());
  const status = statusForRecord(nextRecord);
  const recordWithStatus = { ...nextRecord, status, updatedAt: Date.now() };
  return {
    recordsByWorkspaceId: {
      ...state.recordsByWorkspaceId,
      [workspaceId]: {
        ...workspaceRecords,
        [sessionId]: recordWithStatus,
      },
    },
    statusesByWorkspaceId: updateWorkspaceStatus(state.statusesByWorkspaceId, workspaceId, sessionId, status),
  };
}

function withRunStatus(record: SessionActivityRecord, status: unknown): SessionActivityRecord {
  const normalized = normalizeRunStatus(status);
  const runActive = normalized === "running" || normalized === "retry";
  return {
    ...record,
    runActive,
    assistantOutput: runActive && record.runActive ? record.assistantOutput : false,
    errorActive: runActive ? false : record.errorActive,
    errorMessage: runActive ? null : record.errorMessage,
    compacting: runActive ? record.compacting : false,
    // A pending permission or question outlives the run that raised it. The
    // engine reports the session idle while it blocks on the user, so the
    // run status is authoritative for `runActive` but never for these: only
    // a reply (`permission.replied` / `question.replied`) or the reconnect
    // reconciliation may clear them. Dropping them here left the sidebar
    // blank while the approval modal was still open, because an idle
    // session renders no indicator at all.
    waitingPermissionIds: record.waitingPermissionIds,
    waitingQuestionIds: record.waitingQuestionIds,
  };
}

function sameActivity(a: SessionActivityRecord, b: SessionActivityRecord) {
  return a.runActive === b.runActive && a.assistantOutput === b.assistantOutput && a.errorActive === b.errorActive &&
    a.errorMessage === b.errorMessage && a.compacting === b.compacting;
}

function removeValue(values: string[], value: string) {
  return values.filter((item) => item !== value);
}

function addValue(values: string[], value: string) {
  return values.includes(value) ? values : [...values, value];
}

export const useSessionActivityStore = create<SessionActivityStore>((set, get) => ({
  recordsByWorkspaceId: {},
  statusesByWorkspaceId: {},
  getStatus: (workspaceId, sessionId) => (
    get().statusesByWorkspaceId[workspaceId]?.[sessionId] ?? "idle"
  ),
  getSessionError: (workspaceId, sessionId) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();

    if (!workspace || !session) {
      return null;
    }

    const record = get().recordsByWorkspaceId[workspace]?.[session];

    if (!record?.errorActive) {
      return null;
    }

    return record.errorMessage;
  },
  seedWorkspaceSessions: (workspaceId, sessions) => {
    const id = workspaceId.trim();
    if (!id) return;
    set((state) => {
      let nextState = state;
      for (const session of sessions) {
        const sessionId = session.id.trim();
        if (!sessionId) continue;
        const status = sessionRunStatus(session);
        if (status === undefined || status === null) continue;
        nextState = {
          ...nextState,
          ...updateRecord(nextState, id, sessionId, (record) => {
            const normalized = normalizeRunStatus(status);
            const runActive = normalized === "running" || normalized === "retry";
            if (!runActive && record.status !== "idle") return record;
            return {
              ...record,
              runActive,
              assistantOutput: runActive && record.runActive ? record.assistantOutput : false,
              errorActive: runActive ? false : record.errorActive,
              errorMessage: runActive ? null : record.errorMessage,
              compacting: runActive ? record.compacting : false,
              waitingPermissionIds: runActive ? record.waitingPermissionIds : [],
              waitingQuestionIds: runActive ? record.waitingQuestionIds : [],
            };
          }),
        };
      }
      return nextState;
    });
  },
  seedSessionRun: (workspaceId, sessionId, status, assistantOutput) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    set((state) => updateRecord(state, workspace, session, (record) => {
      const normalized = normalizeRunStatus(status);
      const runActive = normalized === "running" || normalized === "retry";
      if (!runActive && record.status !== "idle") return record;
      return {
        ...record,
        runActive,
        assistantOutput: runActive && assistantOutput,
        errorActive: runActive ? false : record.errorActive,
        errorMessage: runActive ? null : record.errorMessage,
        compacting: runActive ? record.compacting : false,
        waitingPermissionIds: runActive ? record.waitingPermissionIds : [],
        waitingQuestionIds: runActive ? record.waitingQuestionIds : [],
      };
    }));
  },
  setRunStatus: (workspaceId, sessionId, status) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    set((state) => updateRecord(state, workspace, session, (record) => withRunStatus(record, status)));
  },
  setRunStatuses: (runs) => {
    const state = get();
    const records = { ...state.recordsByWorkspaceId };
    const statuses = { ...state.statusesByWorkspaceId };
    const copies = new Map<string, Record<string, SessionActivityRecord>>();
    const statusCopies = new Map<string, Record<string, SessionActivityStatus>>();
    const now = Date.now();
    for (const run of runs) {
      const workspace = run.workspaceId.trim();
      const session = run.sessionId.trim();
      if (!workspace || !session) continue;
      const previous = records[workspace]?.[session];
      const next = withRunStatus(previous ?? createRecord(), run.status);
      // Unchanged sessions keep their record: subscribers compare identities.
      if (previous && sameActivity(previous, next)) continue;
      const status = statusForRecord(next);
      let copy = copies.get(workspace);
      if (!copy) {
        copy = { ...records[workspace] };
        copies.set(workspace, copy);
        records[workspace] = copy;
      }
      copy[session] = { ...next, status, updatedAt: now };
      if (statuses[workspace]?.[session] === status) continue;
      let statusCopy = statusCopies.get(workspace);
      if (!statusCopy) {
        statusCopy = { ...statuses[workspace] };
        statusCopies.set(workspace, statusCopy);
        statuses[workspace] = statusCopy;
      }
      statusCopy[session] = status;
    }
    if (copies.size) set({ recordsByWorkspaceId: records, statusesByWorkspaceId: statusCopies.size ? statuses : state.statusesByWorkspaceId });
  },
  markMessageRole: (workspaceId, sessionId, messageId, role) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    const message = messageId.trim();
    if (!workspace || !session || !message) return;
    set((state) => updateRecord(state, workspace, session, (record) => ({
      ...record,
      messageRoles: {
        ...record.messageRoles,
        [message]: role,
      },
    })));
  },
  markAssistantOutput: (workspaceId, sessionId, messageId, options) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    const message = messageId?.trim() ?? "";
    if (!workspace || !session) return;
    set((state) => updateRecord(state, workspace, session, (record) => {
      if (!record.runActive) return record;
      if (message && record.messageRoles[message] && record.messageRoles[message] !== "assistant") return record;
      if (message && !record.messageRoles[message] && options?.allowUnknownMessageRole !== true) return record;
      return { ...record, assistantOutput: true };
    }));
  },
  setWaitingRequest: (workspaceId, sessionId, kind, requestId, waiting) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    const request = requestId.trim();
    if (!workspace || !session || !request) return;
    set((state) => updateRecord(state, workspace, session, (record) => {
      const key = kind === "permission" ? "waitingPermissionIds" : "waitingQuestionIds";
      return {
        ...record,
        [key]: waiting ? addValue(record[key], request) : removeValue(record[key], request),
      };
    }));
  },
  replaceWaitingRequests: (workspaceId, sessionId, kind, requestIds) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    const ids = Array.from(new Set(requestIds.map((requestId) => requestId.trim()).filter(Boolean)));
    set((state) => updateRecord(state, workspace, session, (record) => ({
      ...record,
      [kind === "permission" ? "waitingPermissionIds" : "waitingQuestionIds"]: ids,
    })));
  },
  setError: (workspaceId, sessionId, message) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    set((state) => updateRecord(state, workspace, session, (record) => ({
      ...record,
      errorActive: true,
      errorMessage: message ? message : t("session.failed"),
      runActive: false,
      assistantOutput: false,
      compacting: false,
    })));
  },
  clearError: (workspaceId, sessionId) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    set((state) => updateRecord(state, workspace, session, (record) => ({
      ...record,
      errorActive: false,
      errorMessage: null,
    })));
  },
  setCompacting: (workspaceId, sessionId, compacting) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    set((state) => updateRecord(state, workspace, session, (record) => ({
      ...record,
      compacting,
      errorActive: compacting ? false : record.errorActive,
      errorMessage: compacting ? null : record.errorMessage,
    })));
  },
  removeSession: (workspaceId, sessionId) => {
    const workspace = workspaceId.trim();
    const session = sessionId.trim();
    if (!workspace || !session) return;
    set((state) => {
      const workspaceRecords = state.recordsByWorkspaceId[workspace];
      const workspaceStatuses = state.statusesByWorkspaceId[workspace];
      if (!workspaceRecords?.[session] && !workspaceStatuses?.[session]) return state;
      const nextRecords = { ...(workspaceRecords ?? {}) };
      const nextStatuses = { ...(workspaceStatuses ?? {}) };
      delete nextRecords[session];
      delete nextStatuses[session];
      return {
        ...state,
        recordsByWorkspaceId: {
          ...state.recordsByWorkspaceId,
          [workspace]: nextRecords,
        },
        statusesByWorkspaceId: {
          ...state.statusesByWorkspaceId,
          [workspace]: nextStatuses,
        },
      };
    });
  },
}));

export function getSessionActivityStatusLabel(status: SessionActivityStatus) {
  if (status === "thinking") return t("session.assistant_thinking");
  if (status === "responding") return t("session.assistant_responding");
  if (status === "waiting") return t("session.assistant_waiting");
  if (status === "compacting") return t("session.assistant_compacting");
  if (status === "error") return t("session.assistant_error");
  return t("session.assistant_idle");
}

type ActivityRecords = Pick<SessionActivityStore, "recordsByWorkspaceId">;

/** Sessions whose record was added, replaced or removed between two store states. */
export function changedActivityRecords(state: ActivityRecords, previous: ActivityRecords) {
  const changed: { workspaceId: string; sessionId: string }[] = [];
  const collect = (from: ActivityRecords, to: ActivityRecords, removedOnly: boolean) => {
    for (const [workspaceId, records] of Object.entries(from.recordsByWorkspaceId)) {
      const other = to.recordsByWorkspaceId[workspaceId];
      if (records === other) continue;
      for (const [sessionId, record] of Object.entries(records)) {
        if (removedOnly ? !other?.[sessionId] : record !== other?.[sessionId]) changed.push({ workspaceId, sessionId });
      }
    }
  };
  collect(state, previous, false);
  collect(previous, state, true);
  return changed;
}

useSessionActivityStore.subscribe((state, previous) => {
  for (const { workspaceId, sessionId } of changedActivityRecords(state, previous)) {
    const record = state.recordsByWorkspaceId[workspaceId]?.[sessionId];
    if (record && (record.runActive || Object.keys(record.messageRoles).length)) retainSessionInLists(sessionId);
  }
});
