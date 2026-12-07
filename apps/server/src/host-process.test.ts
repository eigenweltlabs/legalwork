import { expect, test } from "bun:test";
import { channelMessage, hostCallOutputs, hostStartOptions, serializeError } from "./host-channel-schema.js";
import type { ChannelMessage } from "./host-channel.js";
import { ApiError } from "./errors.js";
import { runServerHost, type HostPort } from "./host-process.js";

function fakePort() {
  const sent: ChannelMessage[] = [];
  let listener: ((event: { data: unknown }) => void) | null = null;
  const port: HostPort = {
    on: (_event, next) => { listener = next; },
    postMessage: message => { sent.push(message); },
  };
  const deliver = (data: unknown) => listener?.({ data });
  return { port, sent, deliver };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 5));

test("greets the host and answers calls it cannot serve yet with errors, not crashes", async () => {
  const { port, sent, deliver } = fakePort();
  runServerHost(port, { readChatLog: () => [], exit: () => undefined });
  // The scheduler's state (with the transcription limits) goes to the main process at once.
  expect(sent.map(message => message.type)).toEqual(["workState", "hello"]);
  expect(sent[0]).toMatchObject({ type: "workState", limits: { transcription: { threads: 2 } } });

  deliver({ type: "call", id: 1, kind: "view", input: [] });
  deliver({ type: "call", id: 2, kind: "startupSupport", input: [true] });
  deliver({ type: "call", id: 3, kind: "unknownKind", input: [] });
  deliver({ type: "call", id: 4, kind: "startupSupport", input: ["not a boolean"] });
  deliver({ type: "call", id: 5, kind: "startupRequestsAccount", input: [] });
  deliver({ type: "nonsense" });
  await flush();
  const results = sent.filter((message): message is Extract<ChannelMessage, { type: "result" }> => message.type === "result");
  expect(results.map(message => message.id).sort()).toEqual([1, 2, 3, 4, 5]);
  expect(results.every(message => message.ok === false)).toBe(true);
});

test("start options and messages are checked at the boundary", () => {
  const options = {
    server: { host: "127.0.0.1", port: 0, token: "t", hostToken: "h", workspaces: [], configPath: "/cfg/server.json", manageOpencode: true },
    rawHttpNodeExecutable: { value: "/node" },
    toolImageRasterRuntime: { error: "missing" },
    hooks: { approval: true, support: true, pickDirectory: true, renderHtmlPdf: true, decryptLegacySecrets: true, recorder: true },
  };
  expect(hostStartOptions.parse(options)).toEqual(options);
  expect(hostStartOptions.safeParse({ ...options, server: { ...options.server, port: "1" } }).success).toBe(false);
  expect(channelMessage.safeParse({ type: "result", id: 1, ok: true, value: { any: "thing" } }).success).toBe(true);
  expect(channelMessage.safeParse({ type: "call", id: 1, kind: "view" }).success).toBe(false);
});

test("host answers are validated before the server uses them", () => {
  expect(hostCallOutputs.approval.safeParse("allow").success).toBe(true);
  expect(hostCallOutputs.approval.safeParse("yes").success).toBe(false);
  expect(hostCallOutputs.renderHtmlPdf.safeParse(new Uint8Array([1])).success).toBe(true);
  expect(hostCallOutputs.renderHtmlPdf.safeParse("pdf").success).toBe(false);
  expect(hostCallOutputs.recorderStatus.safeParse({ available: true, recordingActive: false, liveTranscriptActive: false, fileName: null, error: null }).success).toBe(true);
});

test("errors keep their API status and code across the boundary", () => {
  expect(serializeError(new ApiError(404, "browser_password_not_found", "gone"))).toEqual({ message: "gone", name: "Error", status: 404, code: "browser_password_not_found" });
  expect(serializeError("plain")).toEqual({ message: "plain" });
});
