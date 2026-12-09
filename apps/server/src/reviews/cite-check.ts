import { createHash, randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { CiteCheckDocumentSchema, type CiteCheckDocument, type CiteCheckItem } from "@legalwork/types/cite-check";
import { ApiError } from "../errors.js";
import { atomicJson, missing, readJson, serialized, within } from "./storage.js";
import { docxEvidence, prepareReviewEvidence, sourceHash } from "./evidence.js";
import { reviewSourcePage } from "./source-page.js";
import type { DocumentPreparation } from "../document-preparation/service.js";
import { workspaceFileRoot } from "../project-storage-paths.js";
import { projectFilePath } from "@legalwork/types/project-files";
import { CiteCheckProviderDefaultsSchema, type CiteCheckProviderDefaults } from "@legalwork/types/cite-check";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const normalized = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim();
type CiteCheckPageText = { text: string; page: number | null; source: "native" | "ocr" };
function staleItem(item: CiteCheckItem): CiteCheckItem { return { ...item, verification: "stale" }; }

export class CiteCheckDefaultsStore {
  constructor(private readonly directory: string) {}

  private async path() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const root = await realpath(this.directory);
    return join(root, "cite-check-defaults.json");
  }

  async read(): Promise<CiteCheckProviderDefaults> {
    const path = await this.path();
    try { return await readJson(path, CiteCheckProviderDefaultsSchema); }
    catch (error) { if (missing(error)) return {}; throw error; }
  }

  async save(value: CiteCheckProviderDefaults) {
    const path = await this.path(), defaults = CiteCheckProviderDefaultsSchema.parse(value);
    await serialized(path, () => atomicJson(path, defaults));
    return defaults;
  }
}

/** Project-local ledger for draft anchored citation decisions. Events are append-only. */
export class CiteCheckStore {
  constructor(private readonly workspace: string, private readonly preparation?: DocumentPreparation, private readonly contentPath?: string) {}

  private fileRoot(path: string) { return workspaceFileRoot({ path: this.workspace, contentPath: this.contentPath }, path); }

  private async root() {
    const root = await realpath(this.workspace);
    let directory = root;
    for (const segment of [".opencode", "legalwork", "cite-check"]) {
      directory = join(directory, segment);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!within(root, await realpath(directory))) throw new ApiError(403, "cite_check_path", "Cite Check storage must remain inside the project.");
    }
    return directory;
  }

  private async path(id: string) { return join(await this.root(), `${z.string().uuid().parse(id)}.json`); }

  async getOrCreate(draftPath: string) {
    const { source: draft, hash: draftHash } = await sourceHash(this.fileRoot(draftPath), draftPath);
    const digest = hash(draft.path).slice(0, 32);
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20)}`;
    const path = await this.path(id);
    return serialized(path, async () => {
      try {
        const current = await readJson(path, CiteCheckDocumentSchema);
        return this.refresh(current, draftHash);
      } catch (error) {
        if (!missing(error)) throw error;
        const now = Date.now();
        const document = CiteCheckDocumentSchema.parse({ id, draftPath: draft.path, draftHash, revision: 0, createdAt: now, updatedAt: now, items: [] });
        await atomicJson(path, document);
        return document;
      }
    });
  }

  private async refresh(document: CiteCheckDocument, draftHash: string) {
    let changed = document.draftHash !== draftHash;
    const sourceHashes = new Map<string, Promise<string | null>>();
    const currentSourceHash = (path: string) => {
      let current = sourceHashes.get(path);
      if (!current) { current = sourceHash(this.fileRoot(path), path).then(value => value.hash).catch(() => null); sourceHashes.set(path, current); }
      return current;
    };
    const items = await Promise.all(document.items.map(async item => {
      let verification = item.verification;
      if (document.draftHash !== draftHash) verification = "stale";
      else if (item.sourcePath && item.sourceHash) {
        if (await currentSourceHash(item.sourcePath) !== item.sourceHash) verification = "stale";
      }
      if (verification !== item.verification) changed = true;
      return { ...item, verification };
    }));
    if (!changed) return document;
    const updated = { ...document, draftHash, items, revision: document.revision + 1, updatedAt: Date.now() };
    await atomicJson(await this.path(document.id), CiteCheckDocumentSchema.parse(updated));
    return updated;
  }

  async addItem(documentId: string, input: { anchor: string; citation: string; category: CiteCheckItem["category"]; sourcePath: string | null; sourceQuote: string; page: number | null; integrationId?: string | null }) {
    const path = await this.path(documentId);
    return serialized(path, async () => {
      const document = await readJson(path, CiteCheckDocumentSchema);
      if (document.items.length >= 500) throw new ApiError(413, "cite_check_items", "This draft has reached the Cite Check item limit.");
      const currentDraft = await sourceHash(this.fileRoot(document.draftPath), document.draftPath);
      if (currentDraft.hash !== document.draftHash) throw new ApiError(409, "cite_check_draft_changed", "The draft changed. Reopen Cite Check to refresh its anchors.");
      const draftEvidence = await this.pages(currentDraft.source.path, currentDraft.bytes);
      const anchor = normalized(input.anchor);
      const draftMatches = draftEvidence.pages.reduce((count, page) => count + normalized(page.text).split(anchor).length - 1, 0);
      if (draftMatches !== 1) throw new ApiError(409, "cite_check_anchor_missing", draftMatches ? "This statement appears more than once in the saved draft. Select a longer passage." : "The selected statement no longer matches the saved draft.");
      let sourceHashValue: string | null = null;
      let sourcePreparationPath: string | undefined;
      let verification: CiteCheckItem["verification"] = "unresolved";
      let verificationSource: CiteCheckItem["verificationSource"] = null;
      if (input.sourcePath) {
        projectFilePath.parse(input.sourcePath);
        let source: Awaited<ReturnType<typeof sourceHash>> | undefined;
        try { source = await sourceHash(this.fileRoot(input.sourcePath), input.sourcePath); }
        catch (error) { if (!missing(error)) throw error; }
        if (source) {
          sourceHashValue = source.hash;
          const quote = normalized(input.sourceQuote);
          if (quote) {
            const sourceEvidence = await this.pages(source.source.path, source.bytes).catch((): Awaited<ReturnType<typeof this.pages>> => ({ pages: [] }));
            sourcePreparationPath = sourceEvidence.preparationPath;
            const matches = sourceEvidence.pages.filter(page => normalized(page.text).split(quote).length === 2 && (input.page === null || input.page === page.page));
            const preferred = matches.find(page => page.source === "native") ?? matches.find(page => page.source === "ocr");
            const needsPage = /\.(?:pdf|png|jpe?g|webp)$/i.test(source.source.path);
            const uniquePinpoint = preferred?.page === null ? matches.length === 1 : matches.every(page => page.page === preferred?.page);
            if (preferred && uniquePinpoint && (!needsPage || input.page === preferred.page)) { verification = "verified"; verificationSource = preferred.source; }
            if ((await sourceHash(this.fileRoot(input.sourcePath), input.sourcePath)).hash !== source.hash) throw new ApiError(409, "cite_check_source_changed", "The source changed while its evidence was being checked.");
          }
        }
      }
      if (document.items.some(item => item.anchor === input.anchor && item.citation === input.citation && item.category === input.category && item.sourcePath === input.sourcePath && item.sourceQuote === input.sourceQuote && item.integrationId === (input.integrationId ?? null) && item.sourceHash === sourceHashValue)) return document;
      const item = {
        id: randomUUID(), draftPath: document.draftPath, draftHash: document.draftHash, anchor: input.anchor,
        citation: input.citation, category: input.category, sourcePath: input.sourcePath, sourceHash: sourceHashValue,
        ...(sourcePreparationPath ? { preparationPath: sourcePreparationPath } : {}),
        integrationId: input.integrationId ?? null,
        sourceQuote: input.sourceQuote, page: input.page, verification, verificationSource, createdAt: Date.now(), decisions: [],
      } satisfies CiteCheckItem;
      const next = CiteCheckDocumentSchema.parse({ ...document, revision: document.revision + 1, updatedAt: Date.now(), items: [...document.items, item] });
      if ((await sourceHash(this.fileRoot(document.draftPath), document.draftPath)).hash !== document.draftHash) throw new ApiError(409, "cite_check_draft_changed", "The draft changed while this citation was being checked.");
      await atomicJson(path, next);
      return next;
    });
  }

  async saveProviders(documentId: string, providers: CiteCheckDocument["providerDefaults"]) {
    const path = await this.path(documentId);
    return serialized(path, async () => {
      const document = await readJson(path, CiteCheckDocumentSchema);
      const next = CiteCheckDocumentSchema.parse({ ...document, revision: document.revision + 1, updatedAt: Date.now(), providerDefaults: providers });
      await atomicJson(path, next);
      return next;
    });
  }

  async sourcePage(documentId: string, itemId: string, page: number, signal: AbortSignal) {
    const document = await readJson(await this.path(documentId), CiteCheckDocumentSchema);
    const item = document.items.find(entry => entry.id === itemId);
    if (!item || item.verification !== "verified" || !item.sourcePath || !item.sourceHash || !item.page || !item.sourceQuote) throw new ApiError(409, "cite_check_source_unresolved", "This item has no verified paginated source pinpoint.");
    const current = await sourceHash(this.fileRoot(item.sourcePath), item.sourcePath);
    if (current.hash !== item.sourceHash) throw new ApiError(409, "cite_check_source_changed", "The source changed after this evidence was pinned.");
    const preview = await reviewSourcePage(this.fileRoot(item.sourcePath), current.source.path, {
      sourceHash: item.sourceHash, preparationPath: item.preparationPath,
      citations: [{ page: item.page, quote: item.sourceQuote, source: item.verificationSource ?? undefined }],
    }, 0, signal, page, this.workspace);
    return { ...preview, verificationSource: item.verificationSource ?? undefined };
  }

  async decide(documentId: string, itemId: string, decision: "yes" | "no" | "yes-note", note: string | undefined, actor: string) {
    const path = await this.path(documentId);
    return serialized(path, async () => {
      const document = await readJson(path, CiteCheckDocumentSchema);
      if (!document.items.some(item => item.id === itemId)) throw new ApiError(404, "cite_check_item", "Cite Check item not found.");
      let draftHash = document.draftHash;
      let draftUnavailable = false;
      try { draftHash = (await sourceHash(this.fileRoot(document.draftPath), document.draftPath)).hash; } catch { draftUnavailable = true; }
      let changed = draftUnavailable || draftHash !== document.draftHash;
      const sourceHashes = new Map<string, Promise<string | null>>();
      const currentSourceHash = (sourcePath: string) => {
        let current = sourceHashes.get(sourcePath);
        if (!current) { current = sourceHash(this.fileRoot(sourcePath), sourcePath).then(value => value.hash).catch(() => null); sourceHashes.set(sourcePath, current); }
        return current;
      };
      const items = await Promise.all(document.items.map(async item => {
        if (draftUnavailable || draftHash !== document.draftHash) return staleItem(item);
        if (item.sourcePath && item.sourceHash) {
          if (await currentSourceHash(item.sourcePath) !== item.sourceHash) return staleItem(item);
        }
        return item;
      }));
      changed ||= items.some((item, index) => item.verification !== document.items[index]?.verification);
      const target = items.find(item => item.id === itemId);
      let base = document;
      if (changed) {
        base = CiteCheckDocumentSchema.parse({ ...document, draftHash, items, revision: document.revision + 1, updatedAt: Date.now() });
        await atomicJson(path, base);
      }
      if (target?.verification === "stale") throw new ApiError(409, "cite_check_stale", "The draft or source changed. Reload Cite Check before recording a decision.");
      const event = { id: randomUUID(), itemId, decision, ...(note ? { note } : {}), actor, createdAt: Date.now() };
      const next = CiteCheckDocumentSchema.parse({ ...base, revision: base.revision + 1, updatedAt: Date.now(), items: base.items.map(item => item.id === itemId ? { ...item, decisions: [...item.decisions, event] } : item) });
      await atomicJson(path, next);
      return next;
    });
  }

  private async pages(path: string, bytes: Uint8Array): Promise<{ pages: CiteCheckPageText[]; preparationPath?: string }> {
    if (bytes.byteLength > 64 * 1024 * 1024) throw new ApiError(413, "cite_check_text", "This document is too large to verify.");
    if (/\.docx$/i.test(path)) return { pages: docxEvidence(bytes).map((page): CiteCheckPageText => ({ text: page.text, page: page.page, source: "native" })) };
    if (/\.(?:pdf|png|jpe?g|webp)$/i.test(path)) {
      if (!this.preparation) return { pages: [] };
      const evidence = await prepareReviewEvidence({ workspace: this.workspace, contentPath: this.contentPath, path, preparation: this.preparation,
        signal: new AbortController().signal, force: false, onProgress: async () => undefined });
      return { pages: evidence.pages.filter(page => page.status === "complete" && page.text.trim()).map(page => ({ text: page.text, page: page.page, source: page.source ?? "native" })), ...(evidence.preparationPath ? { preparationPath: evidence.preparationPath } : {}) };
    }
    return { pages: [{ text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), page: 1, source: "native" }] };
  }
}
