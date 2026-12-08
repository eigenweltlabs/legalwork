import { type BridgeActivity, pendingRequests, watchBridge } from "../bridge";
import { type ButtonTarget, type FieldTarget, foldName, scan, valueText } from "./outline";
import { AgentValueError } from "./registry";

// The assistant uses the app: it reads it (view), and it fills fields and
// presses a button (use). Values go to the controls directly, in the order
// given, and after each one the app gets the time to react: a choice may bring
// up further fields, a record picker may be loading its records.

export type Applied = { field: string; ok: boolean; ref?: string; label?: string; value?: string; message?: string };
export type Pressed = { button: string; ok: boolean; ref?: string; name?: string; message?: string };
export type UseResult = { applied: Applied[]; pressed: Pressed | null; events: string[]; settled: boolean; outline: string };

/** How long the app may take to come to rest after a value or a press before the assistant is told it is still busy. */
const REST_MS = 20_000;
/** After a value: one short beat without a change to the document. */
const BEAT_MS = 10;
/** After a press, which may save and load: three longer ones. */
const QUIET_MS = 50;
const QUIET_ROUNDS = 3;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One turn of the event loop, on a message rather than a timer: React commits what was set. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * Waits until the app has come to rest: for `rounds` beats in a row the
 * document did not change, nothing it asked LegalWork for is open and the
 * field is not loading. False when it is still busy at the end of the wait.
 */
async function rested(beat: number, rounds: number, target: FieldTarget | null = null): Promise<boolean> {
  const until = Date.now() + REST_MS;
  let changed = false;
  const observer = new MutationObserver(() => {
    changed = true;
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  try {
    for (let quiet = 0; Date.now() < until; ) {
      changed = false;
      await turn();
      await wait(beat);
      quiet = !changed && pendingRequests() === 0 && !target?.read()?.busy ? quiet + 1 : 0;
      if (quiet >= rounds) return true;
    }
    return false;
  } finally {
    observer.disconnect();
  }
}

/** After a value: the app rendered it, and whatever it brought up (further fields, a loaded list) is there. */
const reacted = (target: FieldTarget | null) => rested(BEAT_MS, 1, target);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const under = (section: string) => (section ? ` (under ${JSON.stringify(section)})` : "");

function findField(fields: FieldTarget[], key: string): FieldTarget | string {
  const byRef = fields.find((field) => field.ref === key);
  if (byRef) return byRef;
  const wanted = foldName(key);
  const named = fields.filter((field) => field.label && foldName(field.label) === wanted);
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1) return `${named.length} fields are called ${JSON.stringify(key)}: ${named.map((field) => `${field.ref}${under(field.section)}`).join(", ")}. Name the one you mean by its reference.`;
  const all = fields.map((field) => `${field.ref} ${JSON.stringify(field.label)}`).join(", ");
  return `There is no field ${JSON.stringify(key)}. ${all ? `The fields are: ${all}.` : "The app shows no fields right now."}`;
}

function findButton(buttons: ButtonTarget[], key: string): ButtonTarget | string {
  const byRef = buttons.find((button) => button.ref === key);
  if (byRef) return byRef;
  const wanted = foldName(key);
  const named = buttons.filter((button) => button.name && foldName(button.name) === wanted);
  const usable = named.filter((button) => !button.disabled);
  if (named.length === 1 && named[0]) return named[0];
  if (usable.length === 1 && usable[0]) return usable[0];
  if (named.length > 1) return `${named.length} buttons are called ${JSON.stringify(key)}: ${named.map((button) => `${button.ref}${under(button.section)}`).join(", ")}. Name the one you mean by its reference.`;
  const all = buttons.map((button) => `${button.ref} ${JSON.stringify(button.name)}`).join(", ");
  return `There is no button ${JSON.stringify(key)}. ${all ? `What can be pressed: ${all}.` : "The app shows nothing to press right now."}`;
}

/** A press as a person makes it, for controls that listen to more than the click. */
function press(element: HTMLElement): void {
  const point = { bubbles: true, cancelable: true, composed: true, button: 0 };
  if (typeof PointerEvent === "function") element.dispatchEvent(new PointerEvent("pointerdown", { ...point, pointerType: "mouse", isPrimary: true }));
  element.dispatchEvent(new MouseEvent("mousedown", point));
  element.focus({ preventScroll: true });
  if (typeof PointerEvent === "function") element.dispatchEvent(new PointerEvent("pointerup", { ...point, pointerType: "mouse", isPrimary: true }));
  element.dispatchEvent(new MouseEvent("mouseup", point));
  element.click();
}

const named = (value: unknown, key: string) => (isRecord(value) && typeof value[key] === "string" ? value[key] : "");

/** What the app did, in a sentence, where the assistant should know of it. */
function describe(activity: BridgeActivity): string | null {
  if ("issue" in activity) return `The app reported a problem: ${activity.issue.message}`;
  const object = named(activity.params, "objectId");
  if (activity.call === "db.save") {
    if (!activity.ok) return `Saving a record of ${JSON.stringify(object)} failed: ${activity.error.message}`;
    const record = isRecord(activity.result) ? activity.result.record : null;
    const title = isRecord(record) && isRecord(record.values) && typeof record.values.name === "string" ? ` ${JSON.stringify(record.values.name)}` : "";
    const created = isRecord(activity.params) && (activity.params.create === true || activity.params.revision === 0);
    return `${created ? "Created" : "Saved"} the record${title} of ${JSON.stringify(object)} in Back Office (id ${named(record, "id") || named(activity.params, "id")}).`;
  }
  if (activity.call === "ui.toast") return `The app told the member: ${JSON.stringify(named(activity.params, "message"))}${named(activity.params, "tone") === "danger" ? " (as an error)" : ""}`;
  if (activity.call === "ui.askAssistant") return activity.ok ? "The app put a prompt into the member's message box in this chat; the member decides whether to send it." : `Handing a prompt to the chat failed: ${activity.error.message}`;
  if (activity.call === "ui.openRecord") return `The app opened a record of ${JSON.stringify(object)} in Back Office (id ${named(activity.params, "id")}).`;
  if (!activity.ok && (activity.call === "db.list" || activity.call === "db.get" || activity.call === "db.schema")) return `Reading ${object ? JSON.stringify(object) : "the Back Office model"} failed: ${activity.error.message}`;
  return null;
}

/** The app as it shows itself once it has loaded what it was loading. */
export async function view(): Promise<{ outline: string; settled: boolean }> {
  const until = Date.now() + REST_MS;
  let settled = await rested(BEAT_MS, 1);
  // A picker that is still reading its records would be shown without them.
  while (settled && scan().fields.some((field) => field.read()?.busy)) {
    if (Date.now() >= until) settled = false;
    else await wait(BEAT_MS);
  }
  return { outline: scan().text, settled };
}

let working: Promise<unknown> = Promise.resolve();

/** Sets the given fields, then presses the given button. One use at a time. */
export function use(params: unknown): Promise<UseResult> {
  const next = working.then(() => run(params), () => run(params));
  working = next.catch(() => undefined);
  return next;
}

async function run(params: unknown): Promise<UseResult> {
  const input = isRecord(params) ? params : {};
  const values = isRecord(input.set) ? Object.entries(input.set) : [];
  const button = typeof input.press === "string" && input.press.trim() ? input.press.trim() : null;
  const events: string[] = [];
  const stop = watchBridge((activity) => {
    const text = describe(activity);
    if (text && !events.includes(text)) events.push(text);
  });
  const applied: Applied[] = [];
  let pressed: Pressed | null = null;
  let settled = true;
  try {
    for (const [key, value] of values) {
      const target = findField(scan().fields, key);
      if (typeof target === "string") {
        applied.push({ field: key, ok: false, message: target });
        continue;
      }
      // A picker that is still reading its records cannot find one by name yet.
      await reacted(target);
      const control = target.read();
      const at = { field: key, ref: target.ref, label: target.label };
      if (!control) applied.push({ ...at, ok: false, message: "The field is no longer on screen." });
      else if (control.disabled) applied.push({ ...at, ok: false, value: valueText(control), message: "The field is read-only right now." });
      else {
        try {
          control.set(value);
        } catch (error) {
          applied.push({ ...at, ok: false, value: valueText(control), message: error instanceof AgentValueError ? error.message : `The app failed on this value: ${error instanceof Error ? error.message : String(error)}` });
          continue;
        }
        await reacted(target);
        const now = target.read();
        applied.push({ ...at, ok: true, ...(now ? { value: valueText(now) } : { message: "The field left the screen after it was set." }) });
      }
    }
    if (button) {
      const { buttons, alerts } = scan();
      const target = findButton(buttons, button);
      if (typeof target === "string") pressed = { button, ok: false, message: target };
      else if (target.memberOnly) pressed = { button, ok: false, ref: target.ref, name: target.name, message: "The app asks the member to confirm this. Only they answer it: tell them it is waiting in the app." };
      else if (target.disabled) pressed = { button, ok: false, ref: target.ref, name: target.name, message: `It is disabled right now.${alerts.length ? ` The app says: ${alerts.join(" / ")}` : ""}` };
      else {
        press(target.element);
        settled = await rested(QUIET_MS, QUIET_ROUNDS);
        pressed = { button, ok: true, ref: target.ref, name: target.name };
      }
    }
  } finally {
    stop();
  }
  return { applied, pressed, events, settled, outline: scan().text };
}

/** Answers what LegalWork asks the frame on the assistant's behalf. */
export async function answerAgent(method: string, params: unknown): Promise<unknown> {
  if (method === "agent.view") return view();
  if (method === "agent.use") return use(params);
  throw new Error(`The app's frame does not know "${method}".`);
}
