/**
 * Server side of the desktop's server process: runs inside an Electron utility
 * process, starts the embedded server on the host's `start` message and turns
 * every host capability into a message on the parent port (see host-channel.ts).
 */
import { ApiError } from "./errors.js";
import { browserPasswords } from "./browser-passwords.js";
import { OAuthVault, oauthVaultPath } from "./file-storage/oauth/vault.js";
import { startEmbeddedServer, type EmbeddedServerHandle, type EmbeddedServerOptions } from "./embedded.js";
import { readStartupSupport } from "./support-ticket.js";
import { readStartupRequestsAccount } from "./eigenwelt-connection-store.js";
import type { ModelDownloadFetch } from "./ocr/models.js";
import { serveBackgroundWork } from "./background-work/host-bridge.js";
import { channelMessage, hostCallOutputs, isServerCall, serializeError, serverCallInputs } from "./host-channel-schema.js";
import type { ChannelMessage, HostCalls, HostStartOptions, SerializedError, ServerCalls, ServerProcessView } from "./host-channel.js";

export type HostPort = {
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  postMessage(message: ChannelMessage): void;
};

export type HostPlatform = {
  /** Chromium networking of the host session (system proxy, enterprise certificates). */
  modelDownloadFetch?: ModelDownloadFetch;
  readChatLog: (sessionId: string) => string[];
  /** Called once the server has stopped on the host's request. */
  exit: () => void;
};

function errorFrom(value: SerializedError) {
  return value.status !== undefined && value.code !== undefined
    ? new ApiError(value.status, value.code, value.message)
    : Object.assign(new Error(value.message), value.name ? { name: value.name } : {});
}

function hostValue<T>(value: { value: T } | { error: string } | undefined, missing: string) {
  return () => {
    if (!value) throw new Error(missing);
    if ("error" in value) throw new Error(value.error);
    return value.value;
  };
}

export function runServerHost(port: HostPort, platform: HostPlatform) {
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let startOptions: HostStartOptions | null = null;
  let server: EmbeddedServerHandle | null = null;
  let started: Promise<EmbeddedServerHandle> | null = null;
  // The background-work scheduler of this process, for the recorder and window input in the main process.
  const work = serveBackgroundWork(message => port.postMessage(message));

  async function call<K extends keyof HostCalls>(kind: K, input: HostCalls[K]["input"], signal?: AbortSignal): Promise<HostCalls[K]["output"]> {
    signal?.throwIfAborted();
    const id = nextId++;
    const value = await new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      signal?.addEventListener("abort", () => {
        if (!pending.delete(id)) return;
        port.postMessage({ type: "abort", id });
        reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      }, { once: true });
      port.postMessage({ type: "call", id, kind, input });
    });
    return hostCallOutputs[kind].parse(value);
  }

  const config = async () => (await (started ?? Promise.reject(new Error("The LegalWork server is not started.")))).config;
  const vault = async () => new OAuthVault(oauthVaultPath(await config()));
  const passthrough = { parse: (value: unknown) => value, safeParse: (value: unknown): { success: true; data: unknown } => ({ success: true, data: value }) };

  const handlers: { [K in keyof ServerCalls]: (...input: ServerCalls[K]["input"]) => Promise<ServerCalls[K]["output"]> } = {
    async view(): Promise<ServerProcessView> {
      const current = await config();
      const engine = server?.managedOpencodeStatus() ?? null;
      return {
        config: {
          configPath: current.configPath,
          opencodeBaseUrl: current.opencodeBaseUrl,
          opencodeUsername: current.opencodeUsername,
          opencodePassword: current.opencodePassword,
          wordAddin: current.wordAddin,
          workspaces: current.workspaces.map(workspace => ({
            id: workspace.id, path: workspace.path, contentPath: workspace.contentPath, previousPath: workspace.previousPath,
            directory: workspace.directory, baseUrl: workspace.baseUrl,
            opencodeUsername: workspace.opencodeUsername, opencodePassword: workspace.opencodePassword,
          })),
        },
        engine,
        execution: server?.managedOpencodeExecution ?? null,
      };
    },
    async invalidateRawHttpTrust() { server?.invalidateRawHttpTrust(); return null; },
    async setWordAddin(wordAddin) {
      if (!server) throw new Error("The server is not running.");
      return server.setWordAddin(wordAddin);
    },
    async networkMayBeBack() { server?.networkMayBeBack(); return null; },
    async stop() {
      const current = server;
      server = null;
      await current?.stop();
      setImmediate(platform.exit);
      return null;
    },
    async startupSupport(includeContact) {
      if (!startOptions?.server.configPath) throw new Error("The LegalWork server is not started.");
      return readStartupSupport(server?.config.configPath ?? startOptions.server.configPath, includeContact);
    },
    async startupRequestsAccount() {
      if (!startOptions?.server.configPath) throw new Error("The LegalWork server is not started.");
      return readStartupRequestsAccount({ configPath: server?.config.configPath ?? startOptions.server.configPath });
    },
    async vaultReady() { await (await vault()).ready(); return null; },
    async vaultGetEntry(id) { return (await vault()).getEntry(id, passthrough); },
    async vaultSetEntry(id, value) { return (await vault()).setEntry(id, passthrough, value); },
    async browserPasswordsList(origin) { return browserPasswords(await config()).list(origin); },
    async browserPasswordsGet(id) { return browserPasswords(await config()).get(id); },
  };

  async function dispatch<K extends keyof ServerCalls>(kind: K, input: unknown[]): Promise<ServerCalls[K]["output"]> {
    const parsed: ServerCalls[K]["input"] = serverCallInputs[kind].parse(input);
    const handler: (...input: ServerCalls[K]["input"]) => Promise<ServerCalls[K]["output"]> = handlers[kind];
    return handler(...parsed);
  }

  function start(options: HostStartOptions) {
    startOptions = options;
    const { hooks } = options;
    const embedded: EmbeddedServerOptions = {
      ...options.server,
      onListening: connection => port.postMessage({ type: "listening", ...connection }),
      ...(platform.modelDownloadFetch ? { modelDownloadFetch: platform.modelDownloadFetch } : {}),
      rawHttpNodeExecutable: hostValue(options.rawHttpNodeExecutable, "No Node.js runtime was provided by the desktop app."),
      toolImageRasterRuntime: hostValue(options.toolImageRasterRuntime, "No image runtime was provided by the desktop app."),
      ...(hooks.decryptLegacySecrets ? { decryptLegacyConnectorSecrets: (value: string) => call("decryptLegacySecret", [value]) } : {}),
      ...(hooks.approval ? { requestHostApproval: (request, signal) => call("approval", [request], signal) } : {}),
      ...(hooks.support ? { desktopSupport: {
        confirm: signal => call("supportConfirm", [], signal),
        collectLogs: (days, signal) => call("supportCollectLogs", [days], signal),
        readChatLog: platform.readChatLog,
      } } : {}),
      ...(hooks.pickDirectory ? { pickDirectory: pickOptions => call("pickDirectory", [pickOptions]) } : {}),
      ...(hooks.renderHtmlPdf ? { renderHtmlPdf: (document, signal) => call("renderHtmlPdf", [document], signal) } : {}),
      ...(hooks.recorder ? { recorder: {
        library: {
          list: () => call("recorderLibraryList", []),
          read: id => call("recorderLibraryRead", [id]),
          rename: async (id, title) => { await call("recorderLibraryRename", [id, title]); },
          link: async (id, projectId, linked) => { await call("recorderLibraryLink", [id, projectId, linked]); },
          trash: async id => { await call("recorderLibraryTrash", [id]); },
          control: input => call("recorderLibraryControl", [input]),
        },
        listRecordings: () => call("recorderListRecordings", []),
        readRecording: id => call("recorderReadRecording", [id]),
        listProjectRecordings: projectId => call("recorderListProjectRecordings", [projectId]),
        readProjectRecording: (projectId, id) => call("recorderReadProjectRecording", [projectId, id]),
        exportProjectRecording: (projectId, id, projectRoot) => call("recorderExportProjectRecording", [projectId, id, projectRoot]),
        shareProjectRecordings: (projectId, folder, known, by) => call("recorderShareProjectRecordings", [projectId, folder, known, by]),
        status: workspacePath => call("recorderStatus", [workspacePath]),
        setLiveTranscript: (enabled, workspacePath) => call("recorderSetLiveTranscript", [enabled, workspacePath]),
      } } : {}),
    };
    started = startEmbeddedServer(embedded);
    started.then(handle => {
      server = handle;
      port.postMessage({ type: "started", port: handle.port, url: handle.url, wordAddinPort: handle.wordAddinPort, selectedWorkspaceId: handle.selectedWorkspaceId });
    }, (error: unknown) => {
      port.postMessage({ type: "startFailed", error: serializeError(error) });
    });
  }

  function receive(message: ChannelMessage) {
    switch (message.type) {
      case "start":
        if (startOptions) throw new Error("The LegalWork server process was asked to start twice.");
        start(message.options);
        return;
      case "result": {
        const waiting = pending.get(message.id);
        if (!waiting) return;
        pending.delete(message.id);
        if (message.ok) waiting.resolve(message.value); else waiting.reject(errorFrom(message.error));
        return;
      }
      case "call": {
        const { id, kind } = message;
        if (!isServerCall(kind)) {
          port.postMessage({ type: "result", id, ok: false, error: { message: `Unknown server call: ${kind}` } });
          return;
        }
        dispatch(kind, message.input).then(
          value => port.postMessage({ type: "result", id, ok: true, value }),
          (error: unknown) => port.postMessage({ type: "result", id, ok: false, error: serializeError(error) }),
        );
        return;
      }
      case "workStart":
      case "workProgress":
      case "workFinish":
      case "workInput":
        work.receive(message);
        return;
      default:
        return;
    }
  }

  port.on("message", event => {
    const parsed = channelMessage.safeParse(event.data);
    if (!parsed.success) {
      console.error("[server-process] ignored a malformed host message");
      return;
    }
    receive(parsed.data);
  });
  port.postMessage({ type: "hello" });
}
