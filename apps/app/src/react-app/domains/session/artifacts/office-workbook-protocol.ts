import type { IWorkbookData } from "@univerjs/core";
import type { Language } from "@/i18n";

/** Messages between the editor and the workbook worker (office-workbook.worker.ts). */
export type WorkbookWorkerRequest =
  | { type: "open"; id: number; buffer: ArrayBuffer; name: string; locale: Language }
  | { type: "save"; id: number; current: IWorkbookData; cacheCalculatedValues: boolean };

export type WorkbookWorkerResponse =
  | { id: number; ok: true; type: "open"; book: IWorkbookData; hasAdvancedContent: boolean }
  | { id: number; ok: true; type: "save"; buffer: ArrayBuffer }
  | { id: number; ok: false; message: string };
