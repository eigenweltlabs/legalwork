/**
 * The one message channel between the Electron main process ("host") and the
 * LegalWork server when the server runs in its own Electron utility process.
 *
 * The window keeps talking to the server over the local HTTP API. This channel
 * only carries what the server needs from the host (dialogs, safeStorage, PDF
 * rendering, recorder) and what the host needs from the server (engine
 * connection for the browser panel, the credential vault, support data,
 * lifecycle). Messages are structured-cloned in memory: secrets (tokens, the
 * engine password, vault entries) cross only here, never through the command
 * line, the environment or a log line.
 *
 * Types only, so the Electron side can import them; the runtime checks are in
 * host-channel-schema.ts.
 */
import type { WordAddinConfig } from "./types.js";
import type { EigenweltAccountIdentity, HostApprovalRequest, StartupSupportView, SupportTicketChoice } from "@legalwork/types/desktop-ipc";
import type { AudioRecordingDetail, AudioRecordingMeta } from "@legalwork/types/audio";
import type { JobKind, JobOrigin, JobSnapshot } from "./background-work/scheduler.js";
import type { BackgroundBudgets } from "./background-work/budgets.js";

type Call<I extends unknown[], O> = { input: I; output: O };

export type PickDirectoryOptions = { title?: string; defaultPath?: string; returnFocusTo?: string };
export type RecorderControlInput = { action: "status" | "start" | "stop"; title?: string; projectId?: string; recordingId?: string; sources?: ("microphone" | "system")[] };
export type LiveTranscriptStatus = { available: boolean; recordingActive: boolean; liveTranscriptActive: boolean; fileName: string | null; error: string | null };
export type ProjectRecording = Pick<AudioRecordingMeta, "id" | "title" | "durationMs" | "status" | "segmentCount">;

/** Server → host: capabilities only the Electron main process has. */
export type HostCalls = {
  approval: Call<[request: HostApprovalRequest], "allow" | "deny">;
  supportConfirm: Call<[], SupportTicketChoice>;
  supportCollectLogs: Call<[days: number], string>;
  pickDirectory: Call<[options: PickDirectoryOptions], string | null>;
  renderHtmlPdf: Call<[document: { html: string; sourceUrl: string; title: string }], Uint8Array>;
  decryptLegacySecret: Call<[value: string], string>;
  recorderLibraryList: Call<[], AudioRecordingMeta[]>;
  recorderLibraryRead: Call<[id: string], AudioRecordingDetail | null>;
  recorderLibraryRename: Call<[id: string, title: string], null>;
  recorderLibraryLink: Call<[id: string, projectId: string, linked: boolean], null>;
  recorderLibraryTrash: Call<[id: string], null>;
  recorderLibraryControl: Call<[input: RecorderControlInput], unknown>;
  recorderListRecordings: Call<[], AudioRecordingMeta[]>;
  recorderReadRecording: Call<[id: string], AudioRecordingDetail | null>;
  recorderListProjectRecordings: Call<[projectId: string], ProjectRecording[]>;
  recorderReadProjectRecording: Call<[projectId: string, id: string], Pick<AudioRecordingDetail, "segments"> | null>;
  recorderExportProjectRecording: Call<[projectId: string, id: string, projectRoot: string], boolean>;
  recorderShareProjectRecordings: Call<[projectId: string, folder: string, known: string[], by: string | null], string[]>;
  recorderStatus: Call<[workspacePath: string], LiveTranscriptStatus>;
  recorderSetLiveTranscript: Call<[enabled: boolean, workspacePath: string], LiveTranscriptStatus>;
};

/** The parts of the server configuration the host reads to reach the engine (same fields the in-process host reads). */
export type ServerConfigView = {
  configPath?: string;
  opencodeBaseUrl?: string;
  opencodeUsername?: string;
  opencodePassword?: string;
  /** The Word add-in listener settings (the host turns it on and off). */
  wordAddin?: WordAddinConfig;
  workspaces: Array<{
    id: string; path: string; contentPath?: string; previousPath?: string; directory?: string;
    baseUrl?: string; opencodeUsername?: string; opencodePassword?: string;
  }>;
};

export type ServerProcessView = {
  config: ServerConfigView;
  engine: { running: boolean; pid: number | null } | null;
  /** Redacted spawn details of the engine (OpencodeExecutionSnapshot). */
  execution: { command: string; args: string[]; cwd: string; env: Array<{ name: string; value: string }> } | null;
};

/** Host → server. */
export type ServerCalls = {
  view: Call<[], ServerProcessView>;
  invalidateRawHttpTrust: Call<[], null>;
  /** Turns the Word add-in listener on or off in the running server; answers the bound port. */
  setWordAddin: Call<[wordAddin: WordAddinConfig], number | null>;
  /** The network may be back: profiles waiting for the platform try again now. */
  networkMayBeBack: Call<[], null>;
  stop: Call<[], null>;
  startupSupport: Call<[includeContact: boolean], StartupSupportView>;
  /** The signed-in account when the firm has turned Requests on, else null. */
  startupRequestsAccount: Call<[], EigenweltAccountIdentity | null>;
  vaultReady: Call<[], null>;
  vaultGetEntry: Call<[id: string], unknown>;
  /** All vault writes happen in the server process, so its in-process lock serialises them. */
  vaultSetEntry: Call<[id: string, value: unknown], boolean>;
  browserPasswordsList: Call<[origin?: string], unknown>;
  browserPasswordsGet: Call<[id: string], unknown>;
};

type HostValue<T> = { value: T } | { error: string };

/** Plain values of the embedded server options; host callbacks become `hooks` flags. */
export type HostStartOptions = {
  server: {
    configPath?: string;
    host: string;
    port: number;
    token: string;
    hostToken: string;
    workspaces: string[];
    corsOrigins?: string[];
    defaultApprovalMode?: "manual" | "auto";
    opencodeBaseUrl?: string;
    opencodeUsername?: string;
    opencodePassword?: string;
    opencodeDirectory?: string;
    manageOpencode?: boolean;
    opencodeBin?: string;
    opencodeCwd?: string;
    opencodeSdkDirectory?: string;
    projectsDirectory?: string;
    wordAddin?: boolean;
    wordAddinPort?: number;
    wordAddinCert?: string;
    wordAddinKey?: string;
    wordAddinDist?: string;
  };
  rawHttpNodeExecutable?: HostValue<string>;
  toolImageRasterRuntime?: HostValue<{ executable: string; canvas: string; imageSize: string }>;
  hooks: { approval: boolean; support: boolean; pickDirectory: boolean; renderHtmlPdf: boolean; decryptLegacySecrets: boolean; recorder: boolean };
};

/**
 * The background-work scheduler lives in the server process; the main process (recorder imports, window input)
 * uses it through these messages (background-work/host-bridge.ts ↔ apps/desktop/electron/background-work.mjs).
 * Main names its jobs; the server answers with its whole state whenever the scheduler changes it.
 */
export type WorkMessage =
  /** Main → server. */
  | { type: "workStart"; id: string; kind: JobKind; origin: JobOrigin; label: string; cancellable: boolean }
  | { type: "workProgress"; id: string; done: number; total?: number }
  | { type: "workFinish"; id: string }
  | { type: "workInput" }
  /** Server → main: sent once when the server process loads (limits before the first transcription) and on every change. */
  | { type: "workState"; limits: Pick<BackgroundBudgets, "transcription">; jobs: JobSnapshot[] }
  /** Server → main: the scheduler cancelled one of main's jobs. */
  | { type: "workCancel"; id: string };

export type SerializedError = { message: string; name?: string; status?: number; code?: string };

/** Every message on the channel, in both directions. */
export type ChannelMessage =
  | { type: "boot"; serverDistDirectory: string; logsDirectory: string }
  | { type: "hello" }
  | { type: "start"; options: HostStartOptions }
  | { type: "listening"; port: number; url: string }
  | { type: "started"; port: number; url: string; wordAddinPort: number | null; selectedWorkspaceId: string | null }
  | { type: "startFailed"; error: SerializedError }
  | { type: "call"; id: number; kind: string; input: unknown[] }
  | { type: "abort"; id: number }
  | { type: "result"; id: number; ok: true; value: unknown }
  | { type: "result"; id: number; ok: false; error: SerializedError }
  | WorkMessage;
