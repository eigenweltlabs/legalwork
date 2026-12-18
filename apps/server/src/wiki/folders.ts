import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { WikiFolder, WikiFolderInput, WikiRegistration } from "@legalwork/types/wiki";
import { within } from "../agent-sandbox/files.js";
import { assertExternalFolder } from "../legal-storage/native/mount.js";
import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";

/**
 * A wiki's folders: further folders its agent works with, chosen in the
 * wiki's Agent access settings, like a project's folders. A folder on this
 * computer is opened to the agent's file tools (engine rules and the wiki's
 * native file guard); one in a storage is reached through the storage tools.
 * The agent reads and writes them without asking, within the user's own
 * rights there.
 */
const name = z.string().trim().min(1).max(255);
const local = { kind: z.literal("local"), name, path: z.string().min(1).max(4096) };
const storage = { kind: z.literal("storage"), name, rootId: z.string().min(1).max(500), path: z.string().max(4096) };
const id = z.string().min(1).max(100);
export const wikiFolderSchema = z.discriminatedUnion("kind", [z.object({ id, ...local }), z.object({ id, ...storage })]);
export const wikiFolderInputSchema = z.discriminatedUnion("kind", [z.object({ id: id.optional(), ...local }).strict(), z.object({ id: id.optional(), ...storage }).strict()]);
export const MAX_WIKI_FOLDERS = 50;

/**
 * The folders as the agent uses them: one here by its real path, in a storage as chosen; each once, none in the wiki itself.
 * A folder the wiki has, unchanged, stays as it is, also while its drive is not connected.
 */
export async function settleWikiFolders(wiki: Pick<WikiRegistration, "root" | "folders">, inputs: WikiFolderInput[]): Promise<WikiFolder[]> {
  const wikiRoot = await realpath(wiki.root).catch(() => wiki.root);
  const settled: WikiFolder[] = [];
  for (const input of inputs.slice(0, MAX_WIKI_FOLDERS)) {
    const kept = wiki.folders?.find((folder) => folder.id === input.id && folder.kind === input.kind && folder.path === input.path
      && (folder.kind === "local" || (input.kind === "storage" && folder.rootId === input.rootId)));
    if (kept) {
      if (!settled.some((item) => item.id === kept.id)) settled.push({ ...kept, name: input.name });
      continue;
    }
    const folderId = input.id ?? randomUUID();
    if (input.kind === "storage") {
      const path = input.path.split("/").filter(Boolean).join("/");
      if (!settled.some((item) => item.kind === "storage" && item.rootId === input.rootId && item.path === path))
        settled.push({ id: folderId, kind: "storage", name: input.name, rootId: input.rootId, path });
      continue;
    }
    if (!isAbsolute(input.path)) throw new ApiError(400, "wiki_folder_invalid", "Choose a folder on this computer.");
    const path = await realpath(input.path).catch(() => {
      throw new ApiError(400, "wiki_folder_missing", `${input.name} is not available on this computer. Choose it again or remove it.`);
    });
    assertExternalFolder(path);
    if (!(await stat(path)).isDirectory()) throw new ApiError(400, "wiki_folder_invalid", "Choose a folder, not a file.");
    if (within(wikiRoot, path)) throw new ApiError(400, "wiki_folder_in_wiki", `${input.name} is in this wiki. The wiki's agent works with its own folder already.`);
    if (!settled.some((item) => item.kind === "local" && item.path === path)) settled.push({ id: folderId, kind: "local", name: input.name, path });
  }
  return settled;
}

/** The wiki's folders on this computer, by path: open to its agent's file tools. */
export function wikiLocalFolders(wiki: Pick<WikiRegistration, "folders"> | undefined): string[] {
  return (wiki?.folders ?? []).flatMap((folder) => folder.kind === "local" ? [folder.path] : []);
}

/** The folders on this computer of the wiki that is this workspace, none for any other workspace. */
export async function wikiWorkspaceFolders(config: ServerConfig, workspaceId: string): Promise<string[]> {
  // Loaded here: the wiki store publishes engine settings, which ask for these folders.
  const { WikiStore } = await import("./store.js");
  const wikis = await new WikiStore(config).list({ registrationsOnly: true }).catch(() => []);
  return wikiLocalFolders(wikis.find((wiki) => wiki.workspaceId === workspaceId));
}
