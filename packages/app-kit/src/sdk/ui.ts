import { notify, request } from "../bridge";
import { TITLE_MAX, TOAST_MAX } from "../protocol";
import type { ToastTone } from "./wire";

export type ConfirmOptions = { title: string; description?: string; confirmLabel?: string; destructive?: boolean };
export type ConfirmRequest = { key: number; options: ConfirmOptions; answer: (confirmed: boolean) => void };

// Confirmations wait in line; the kit's providers show the first one as a dialog.
let confirms: ConfirmRequest[] = [];
const listeners = new Set<() => void>();
let nextKey = 1;

function setConfirms(next: ConfirmRequest[]): void {
  confirms = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeConfirms(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getConfirms(): ConfirmRequest[] {
  return confirms;
}

const ignore = () => undefined;
const TONES: readonly ToastTone[] = ["neutral", "success", "warning", "danger"];

/** Things LegalWork does for the app. */
export const ui = {
  toast(message: string, tone: ToastTone = "neutral"): void {
    const text = String(message).slice(0, TOAST_MAX);
    // Another tone (an app may well write "info") is shown as a plain toast rather than refused.
    if (text) request("ui.toast", { message: text, tone: TONES.find((known) => known === tone) ?? "neutral" }).catch(ignore);
  },
  confirm(options: ConfirmOptions): Promise<boolean> {
    return new Promise((resolve) => {
      const key = nextKey++;
      setConfirms([...confirms, {
        key,
        options,
        answer: (confirmed) => {
          setConfirms(confirms.filter((request) => request.key !== key));
          resolve(confirmed);
        },
      }]);
    });
  },
  openRecord(objectId: string, id: string): void {
    request("ui.openRecord", { objectId, id }).catch(ignore);
  },
  /** Opens the task: beside the app in a project's tab, otherwise where LegalWork shows tasks. */
  openTask(id: string): void {
    request("ui.openTask", { id }).catch(ignore);
  },
  /** Puts the text into the message box of the project's chat beside the app; the member reads it and sends it. */
  async askAssistant(prompt: string): Promise<void> {
    await request("ui.askAssistant", { prompt: String(prompt) });
  },
  setTitle(title: string): void {
    notify({ notice: "title", title: String(title).slice(0, TITLE_MAX) });
  },
};
