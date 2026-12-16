import type { IWorkbookData } from "@univerjs/core";
import { currentLocale } from "@/i18n";
import type { WorkbookWorkerRequest, WorkbookWorkerResponse } from "./office-workbook-protocol";

export type WorkbookAdapter = {
  book: IWorkbookData;
  hasAdvancedContent: boolean;
  save(current: IWorkbookData, cacheCalculatedValues?: boolean): Promise<ArrayBuffer>;
  dispose(): void;
};

type Pending = { resolve: (response: WorkbookWorkerResponse) => void; reject: (error: Error) => void };

/**
 * Opens and saves a workbook in a worker, so parsing a large one never
 * blocks the window. The worker keeps the parsed package for saving.
 */
export async function openWorkbookOffThread(buffer: ArrayBuffer, name: string): Promise<WorkbookAdapter> {
  const worker = new Worker(new URL("./office-workbook.worker.ts", import.meta.url), { type: "module" });
  const pending = new Map<number, Pending>();
  let nextId = 0;
  worker.onmessage = (event: MessageEvent<WorkbookWorkerResponse>) => {
    const entry = pending.get(event.data.id);
    pending.delete(event.data.id);
    entry?.resolve(event.data);
  };
  worker.onerror = (event) => {
    for (const entry of pending.values()) entry.reject(new Error(event.message || "Workbook worker failed."));
    pending.clear();
  };
  const call = (request: WorkbookWorkerRequest, transfer: Transferable[] = []) => new Promise<WorkbookWorkerResponse>((resolve, reject) => {
    pending.set(request.id, { resolve, reject });
    worker.postMessage(request, { transfer });
  });
  const dispose = () => {
    worker.terminate();
    for (const entry of pending.values()) entry.reject(new Error("Workbook closed."));
    pending.clear();
  };
  // The caller keeps its buffer; the worker gets its own copy.
  const copy = buffer.slice(0);
  const opened = await call({ type: "open", id: nextId++, buffer: copy, name, locale: currentLocale() }, [copy]).catch((error: unknown) => { dispose(); throw error; });
  if (!opened.ok) { dispose(); throw new Error(opened.message); }
  if (opened.type !== "open") { dispose(); throw new Error("Unexpected workbook worker reply."); }
  return {
    book: opened.book,
    hasAdvancedContent: opened.hasAdvancedContent,
    async save(current, cacheCalculatedValues = false) {
      const saved = await call({ type: "save", id: nextId++, current, cacheCalculatedValues });
      if (!saved.ok) throw new Error(saved.message);
      if (saved.type !== "save") throw new Error("Unexpected workbook worker reply.");
      return saved.buffer;
    },
    dispose,
  };
}
