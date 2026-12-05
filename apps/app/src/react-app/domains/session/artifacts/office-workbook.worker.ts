import { setLocale } from "@/i18n";
import { openWorkbook } from "./office-workbook";
import type { WorkbookWorkerRequest, WorkbookWorkerResponse } from "./office-workbook-protocol";

// Unzipping, the XML parse and SheetJS run here: on the window's thread a
// 100,000-row workbook blocked it for half a minute.
let adapter: Awaited<ReturnType<typeof openWorkbook>> | null = null;

function reply(message: WorkbookWorkerResponse, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer });
}

self.onmessage = async (event: MessageEvent<WorkbookWorkerRequest>) => {
  const request = event.data;
  try {
    if (request.type === "open") {
      setLocale(request.locale);
      adapter = await openWorkbook(request.buffer, request.name);
      reply({ id: request.id, ok: true, type: "open", book: adapter.book, hasAdvancedContent: adapter.hasAdvancedContent });
      return;
    }
    if (!adapter) throw new Error("Workbook is not open.");
    const buffer = await adapter.save(request.current, request.cacheCalculatedValues);
    reply({ id: request.id, ok: true, type: "save", buffer }, [buffer]);
  } catch (error) {
    reply({ id: request.id, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
};
