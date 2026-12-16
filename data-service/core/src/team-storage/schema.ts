// Wire contract v1: the data service's part of LegalWork's
// packages/types/src/file-storage.ts (team storage settings only).
import { z } from "zod";

const endpoint = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, "Use an HTTP(S) endpoint without credentials, query parameters, or a fragment.");
const prefix = z.string().default("");
const host = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-zA-Z0-9.:[\]-]+$/);
const port = z.number().int().min(1).max(65535);
const smbName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^<>:"/\\|?*\x00-\x1f]+$/)
  .refine((v) => !/[. ]$/.test(v) && v !== "." && v !== "..");
const configSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("oauth"),
    provider: z.string().regex(/^[a-z][a-z0-9-]{1,50}$/),
    root: z.string().max(2048).default(""),
    accountId: z.string().min(1).max(500).optional(),
    driveId: z.string().min(1).max(1000).optional(),
    // "team" (one account shared with everyone) is only read from older records
    // and clients; it is saved as each member signing in, or refused.
    sharingMode: z.enum(["member", "team"]).optional(),
  }),
  z.object({
    kind: z.literal("smb"),
    host,
    port: port.default(445),
    share: smbName,
    prefix,
    domain: z.string().default(""),
    username: z.string().min(1),
    encryption: z.enum(["required", "if-offered"]).default("if-offered"),
  }),
  z.object({ kind: z.literal("webdav"), endpoint, username: z.string().default("") }),
  // A network drive or a sync app's folder, as every member's computer finds it; never a folder on one computer.
  z.object({
    kind: z.literal("drive"),
    place: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("network"), server: z.string().min(1).max(253), share: z.string().min(1).max(1024), path: z.string().max(4096).default("") }),
      z.object({ kind: z.literal("cloud"), service: z.string().min(1).max(100), path: z.string().max(4096).default("") }),
    ]),
  }),
  z.object({
    kind: z.literal("s3"),
    endpoint: endpoint.optional(),
    bucket: z.string().min(1),
    region: z.string().min(1),
    prefix,
    accessKeyId: z.string().default(""),
    forcePathStyle: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("azure"),
    endpoint: endpoint.optional(),
    accountName: z.string().min(1),
    container: z.string().min(1),
    prefix,
  }),
  z.object({
    kind: z.literal("gcs"),
    endpoint: endpoint.optional(),
    projectId: z.string().default(""),
    bucket: z.string().min(1),
    prefix,
  }),
  z.object({
    kind: z.literal("sftp"),
    host,
    port: port.default(22),
    username: z.string().min(1),
    rootPath: z.string().default("/"),
    hostFingerprint: z
      .string()
      .regex(
        /^(?:SHA256:[A-Za-z0-9+/]{43}=?|[a-fA-F0-9]{64})$/,
        "Enter the SHA256 connection fingerprint provided by your IT team.",
      ),
  }),
  z.object({
    kind: z.literal("ftp"),
    host,
    port: port.default(21),
    username: z.string().min(1),
    rootPath: z.string().default("/"),
    security: z.enum(["tls", "implicit", "none"]).default("tls"),
  }),
]);

// These remain under secrets: gateways may require private API keys in headers.
// SDK-managed headers must not override signing, transport or conditional saves.
const reservedHeaders = new Set([
  "authorization",
  "host",
  "date",
  "connection",
  "content-length",
  "content-type",
  "content-encoding",
  "content-md5",
  "transfer-encoding",
  "trailer",
  "te",
  "expect",
  "upgrade",
  "proxy-authorization",
  "proxy-connection",
  "range",
]);
export const storageRequestHeadersSchema = z
  .string()
  .max(16_384)
  .transform((text, ctx) => {
    const headers = new Map<string, string>();
    for (const line of text.split(/\r?\n/).filter((line) => line.trim())) {
      const separator = line.indexOf(":");
      const name = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      if (
        separator < 1 ||
        !/^[!#$%&'*+.^_`|~a-z0-9-]+$/.test(name) ||
        /[^\t\x20-\x7e]/.test(line) ||
        !value ||
        headers.has(name) ||
        headers.size >= 20
      ) {
        ctx.addIssue({ code: "custom", message: "Enter up to 20 unique headers, one Name: value per line." });
        return z.NEVER;
      }
      if (reservedHeaders.has(name) || name.startsWith("x-amz-") || name.startsWith("if-")) {
        ctx.addIssue({
          code: "custom",
          message: "Authentication, transport and conditional headers are managed automatically.",
        });
        return z.NEVER;
      }
      headers.set(name, value);
    }
    return Object.fromEntries(headers);
  });

export const storageSecretKeys = [
  "password",
  "privateKey",
  "passphrase",
  "secretAccessKey",
  "sessionToken",
  "requestHeaders",
  "accountKey",
  "sasToken",
  "serviceAccount",
  "nangoConnectionId",
  "nangoOwnerId",
] as const;
export const storageInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  config: configSchema,
  readOnly: z.boolean().default(false),
  enabled: z.boolean().default(true),
  // Older shared connections were always installed automatically.
  teamInstallation: z.enum(["automatic", "optional"]).optional(),
  secrets: z
    .partialRecord(z.enum(storageSecretKeys), z.string().max(32_768))
    .superRefine((secrets, ctx) => {
      if (secrets.requestHeaders === undefined) return;
      const result = storageRequestHeadersSchema.safeParse(secrets.requestHeaders);
      if (!result.success)
        for (const issue of result.error.issues)
          ctx.addIssue({ code: "custom", path: ["requestHeaders"], message: issue.message });
    })
    .default({}),
});

export type StorageInput = z.infer<typeof storageInputSchema>;
export type StorageConfig = StorageInput["config"];
export type StorageKind = StorageConfig["kind"];
export type StorageSecretKey = (typeof storageSecretKeys)[number];
export type TeamStorageConnection = Omit<StorageInput, "secrets"> & {
  id: string;
  version: number;
  updatedAt: string;
  configuredSecrets: StorageSecretKey[];
};
export const storageUpdateSchema = z.object({
  input: storageInputSchema,
  version: z.number().int().positive(),
});
export const publicStorageSchema = storageInputSchema.omit({ secrets: true }).extend({
  id: z.string().uuid(),
  version: z.number().int().positive(),
  updatedAt: z.string(),
  configuredSecrets: z.array(z.enum(storageSecretKeys)),
});
export const storageCatalogSchema = z.object({
  schemaVersion: z.literal(1),
  orgId: z.string(),
  canManage: z.boolean(),
  connections: z.array(publicStorageSchema),
});
