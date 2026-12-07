/** Runtime checks for the host channel (types in host-channel.ts). */
import { z } from "zod";
import type { AudioRecordingDetail, AudioRecordingMeta } from "@legalwork/types/audio";
import type { JobSnapshot } from "./background-work/scheduler.js";
import type { ChannelMessage, HostCalls, HostStartOptions, ProjectRecording, SerializedError, ServerCalls } from "./host-channel.js";

const isObject = (value: unknown) => typeof value === "object" && value !== null;
const hostValue = <T extends z.ZodType>(value: T) => z.union([z.object({ value }), z.object({ error: z.string() })]).optional();

export const hostStartOptions: z.ZodType<HostStartOptions> = z.object({
  server: z.object({
    configPath: z.string().optional(),
    host: z.string(),
    port: z.number().int().nonnegative(),
    token: z.string(),
    hostToken: z.string(),
    workspaces: z.array(z.string()),
    corsOrigins: z.array(z.string()).optional(),
    defaultApprovalMode: z.enum(["manual", "auto"]).optional(),
    opencodeBaseUrl: z.string().optional(),
    opencodeUsername: z.string().optional(),
    opencodePassword: z.string().optional(),
    opencodeDirectory: z.string().optional(),
    manageOpencode: z.boolean().optional(),
    opencodeBin: z.string().optional(),
    opencodeCwd: z.string().optional(),
    opencodeSdkDirectory: z.string().optional(),
    projectsDirectory: z.string().optional(),
    wordAddin: z.boolean().optional(),
    wordAddinPort: z.number().int().optional(),
    wordAddinCert: z.string().optional(),
    wordAddinKey: z.string().optional(),
    wordAddinDist: z.string().optional(),
  }),
  rawHttpNodeExecutable: hostValue(z.string()),
  toolImageRasterRuntime: hostValue(z.object({ executable: z.string(), canvas: z.string(), imageSize: z.string() })),
  hooks: z.object({
    approval: z.boolean(),
    support: z.boolean(),
    pickDirectory: z.boolean(),
    renderHtmlPdf: z.boolean(),
    decryptLegacySecrets: z.boolean(),
    recorder: z.boolean(),
  }),
});

const serializedError: z.ZodType<SerializedError> = z.object({ message: z.string(), name: z.string().optional(), status: z.number().optional(), code: z.string().optional() });

export const channelMessage: z.ZodType<ChannelMessage> = z.union([
  z.object({ type: z.literal("boot"), serverDistDirectory: z.string(), logsDirectory: z.string() }),
  z.object({ type: z.literal("hello") }),
  z.object({ type: z.literal("start"), options: hostStartOptions }),
  z.object({ type: z.literal("listening"), port: z.number(), url: z.string() }),
  z.object({ type: z.literal("started"), port: z.number(), url: z.string(), wordAddinPort: z.number().nullable(), selectedWorkspaceId: z.string().nullable() }),
  z.object({ type: z.literal("startFailed"), error: serializedError }),
  z.object({ type: z.literal("call"), id: z.number().int(), kind: z.string(), input: z.array(z.unknown()) }),
  z.object({ type: z.literal("abort"), id: z.number().int() }),
  z.object({ type: z.literal("result"), id: z.number().int(), ok: z.literal(true), value: z.unknown() }),
  z.object({ type: z.literal("result"), id: z.number().int(), ok: z.literal(false), error: serializedError }),
  z.object({ type: z.literal("workStart"), id: z.string(), kind: z.enum(["ocr", "document-preparation", "transcription", "sandbox-boot"]),
    origin: z.enum(["interactive", "user", "background"]), label: z.string(), cancellable: z.boolean() }),
  z.object({ type: z.literal("workProgress"), id: z.string(), done: z.number(), total: z.number().optional() }),
  z.object({ type: z.literal("workFinish"), id: z.string() }),
  z.object({ type: z.literal("workInput") }),
  z.object({ type: z.literal("workState"), limits: z.custom<Extract<ChannelMessage, { type: "workState" }>["limits"]>(isObject), jobs: z.custom<JobSnapshot[]>(Array.isArray) }),
  z.object({ type: z.literal("workCancel"), id: z.string() }),
]);

export const serverCallInputs: { [K in keyof ServerCalls]: z.ZodType<ServerCalls[K]["input"]> } = {
  view: z.tuple([]),
  invalidateRawHttpTrust: z.tuple([]),
  setWordAddin: z.tuple([z.object({ enabled: z.boolean(), port: z.number().int(), certPath: z.string().optional(), keyPath: z.string().optional(), distPath: z.string().optional() })]),
  networkMayBeBack: z.tuple([]),
  stop: z.tuple([]),
  startupSupport: z.tuple([z.boolean()]),
  startupRequestsAccount: z.tuple([]),
  vaultReady: z.tuple([]),
  vaultGetEntry: z.tuple([z.string()]),
  vaultSetEntry: z.tuple([z.string(), z.unknown()]),
  browserPasswordsList: z.tuple([z.string().optional()]),
  browserPasswordsGet: z.tuple([z.string()]),
};

export function isServerCall(kind: string): kind is keyof ServerCalls {
  return Object.hasOwn(serverCallInputs, kind);
}

const liveTranscriptStatus = z.object({
  available: z.boolean(), recordingActive: z.boolean(), liveTranscriptActive: z.boolean(),
  fileName: z.string().nullable(), error: z.string().nullable(),
});

/** Results from the host are checked at the boundary before the server uses them. */
export const hostCallOutputs: { [K in keyof HostCalls]: z.ZodType<HostCalls[K]["output"]> } = {
  approval: z.enum(["allow", "deny"]),
  supportConfirm: z.enum(["cancel", "without_logs", "with_logs"]),
  supportCollectLogs: z.string(),
  pickDirectory: z.string().nullable(),
  renderHtmlPdf: z.instanceof(Uint8Array),
  decryptLegacySecret: z.string(),
  recorderLibraryList: z.custom<AudioRecordingMeta[]>(Array.isArray),
  recorderLibraryRead: z.custom<AudioRecordingDetail | null>(value => value === null || isObject(value)),
  recorderLibraryRename: z.null(),
  recorderLibraryLink: z.null(),
  recorderLibraryTrash: z.null(),
  recorderLibraryControl: z.unknown(),
  recorderListRecordings: z.custom<AudioRecordingMeta[]>(Array.isArray),
  recorderReadRecording: z.custom<AudioRecordingDetail | null>(value => value === null || isObject(value)),
  recorderListProjectRecordings: z.custom<ProjectRecording[]>(Array.isArray),
  recorderReadProjectRecording: z.custom<Pick<AudioRecordingDetail, "segments"> | null>(value => value === null || isObject(value)),
  recorderExportProjectRecording: z.boolean(),
  recorderShareProjectRecordings: z.array(z.string()),
  recorderStatus: liveTranscriptStatus,
  recorderSetLiveTranscript: liveTranscriptStatus,
};

export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { message: String(error) };
  const status = Reflect.get(error, "status"), code = Reflect.get(error, "code");
  return {
    message: error.message,
    name: error.name,
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof code === "string" ? { code } : {}),
  };
}
