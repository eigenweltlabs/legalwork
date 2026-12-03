import { z } from "zod";

/** Reference-only contract shared with LegalWork. Unknown fields (including credentials) are rejected. */
export const RemoteFolderSchema = z.object({
  id: z.string().uuid(),
  connectionId: z.string().min(1).max(200),
  connectionName: z.string().min(1).max(200),
  organizationId: z.string().max(200).optional(),
  connectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  folder: z.object({
    path: z.string().max(4096),
    name: z.string().min(1).max(255),
    id: z.string().max(512).optional(),
    namespace: z.string().max(512).optional(),
  }).strict(),
}).strict();
export const ProjectRemoteSchema = z.object({
  version: z.literal(1),
  folders: z.array(RemoteFolderSchema).max(30).refine((folders) => new Set(folders.map((folder) => folder.id)).size === folders.length),
  context: z.string().max(24000),
  initialization: z.enum(["none", "pending", "ready"]),
}).strict();

export type ProjectRemoteConfig = z.infer<typeof ProjectRemoteSchema>;
