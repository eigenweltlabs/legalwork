/**
 * Which call applications currently capture a microphone, read through the
 * Windows Core Audio and UI Automation COM APIs. Read-only session metadata:
 * no IAudioClient, audio buffers, microphone activation or routing changes;
 * in browsers only window titles and the address bar outside web documents.
 *
 * COM needs a thread that entered the multithreaded apartment, and UI
 * Automation calls into other processes can block: create the reader in a
 * worker thread (the desktop app's meeting probe does), never on the main one.
 */
import type * as KoffiModule from "koffi";
import { loadKoffi } from "./index.js";

type Koffi = typeof KoffiModule;
type Pointer = NonNullable<unknown>;
type Out<T> = [T | null];
type TypeSpec = Parameters<Koffi["out"]>[0];

export type MeetingDocument = { title: string; url: string };
export type MeetingInputProcess = { executable: string; inputActive: true; documents: MeetingDocument[] };
export type MeetingActivity = { supported: boolean; processes: MeetingInputProcess[] };
export type MeetingActivityReader = (nativeApps: string[], browsers: string[]) => MeetingActivity;

const BUDGET_MS = 800;
// UI Automation control type ids.
const DOCUMENT = 50030, LIST = 50008, TAB = 50018, EDIT = 50004, TOOLBAR = 50021;
const VALUE_PATTERN = 10002;

function guid(text: string) {
  const hex = text.replace(/-/g, "");
  const byte = (index: number) => parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return {
    Data1: parseInt(hex.slice(0, 8), 16),
    Data2: parseInt(hex.slice(8, 12), 16),
    Data3: parseInt(hex.slice(12, 16), 16),
    Data4: [8, 9, 10, 11, 12, 13, 14, 15].map(byte),
  };
}
const CLSID_MMDeviceEnumerator = guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
const IID_IMMDeviceEnumerator = guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
const IID_IAudioSessionManager2 = guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
const IID_IAudioSessionControl2 = guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D");
const CLSID_CUIAutomation = guid("FF48DBA4-60EF-4201-AA87-54103EEF594E");
const IID_IUIAutomation = guid("30CBE57D-D9D0-452A-AB13-7AC5AC4825EE");
const IID_IUIAutomationValuePattern = guid("A94CD8B1-0844-4CD6-9D2D-640537AB39E9");

function safeUrl(text: string): string {
  if (!text || text.length > 4096) return "";
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    url.search = ""; url.hash = ""; url.username = ""; url.password = "";
    return url.href;
  } catch { return ""; }
}

function createReader(koffi: Koffi): MeetingActivityReader {
  const ole32 = koffi.load("ole32.dll");
  const oleaut32 = koffi.load("oleaut32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const user32 = koffi.load("user32.dll");
  // Anonymous types: a worker thread may load this module more than once.
  const GUID = koffi.struct({ Data1: "uint32", Data2: "uint16", Data3: "uint16", Data4: koffi.array("uint8", 8) });
  const GUIDPtr = koffi.pointer(GUID);
  const ENTRY = koffi.struct({
    dwSize: "uint32", cntUsage: "uint32", th32ProcessID: "uint32", th32DefaultHeapID: "uintptr_t", th32ModuleID: "uint32",
    cntThreads: "uint32", th32ParentProcessID: "uint32", pcPriClassBase: "int32", dwFlags: "uint32", szExeFile: koffi.array("char16_t", 260, "String"),
  });
  const call = (convention: string, result: string, args: TypeSpec[]) => koffi.proto(convention, null, result, args);
  const out = koffi.out(koffi.pointer("void *"));
  const outU32 = koffi.out(koffi.pointer("uint32"));
  const outI32 = koffi.out(koffi.pointer("int32"));
  const Release = call("__stdcall", "uint32", ["void *"]);
  const GetOut = call("__stdcall", "int32", ["void *", out]);
  const GetU32 = call("__stdcall", "int32", ["void *", outU32]);
  const GetI32 = call("__stdcall", "int32", ["void *", outI32]);
  const ItemOut = call("__stdcall", "int32", ["void *", "uint32", out]);
  const QueryInterface = call("__stdcall", "int32", ["void *", GUIDPtr, out]);
  const EnumAudioEndpoints = call("__stdcall", "int32", ["void *", "int32", "uint32", out]);
  const Activate = call("__stdcall", "int32", ["void *", GUIDPtr, "uint32", "void *", out]);
  const ElementFromHandle = call("__stdcall", "int32", ["void *", "intptr_t", out]);
  const WalkOut = call("__stdcall", "int32", ["void *", "void *", out]);
  const PatternAs = call("__stdcall", "int32", ["void *", "int32", GUIDPtr, out]);
  const EnumProc = koffi.proto("__stdcall", null, "int32", ["intptr_t", "intptr_t"]);

  const CoInitializeEx: (reserved: null, mode: number) => number = ole32.func("__stdcall", "CoInitializeEx", "int32", ["void *", "uint32"]);
  const CoCreateInstance: (clsid: ReturnType<typeof guid>, outer: null, context: number, iid: ReturnType<typeof guid>, result: Out<Pointer>) => number =
    ole32.func("__stdcall", "CoCreateInstance", "int32", [GUIDPtr, "void *", "uint32", GUIDPtr, out]);
  const SysFreeString: (text: Pointer) => void = oleaut32.func("__stdcall", "SysFreeString", "void", ["void *"]);
  const CreateToolhelp32Snapshot: (flags: number, pid: number) => number = kernel32.func("__stdcall", "CreateToolhelp32Snapshot", "intptr_t", ["uint32", "uint32"]);
  const Process32FirstW: (snapshot: number, entry: { dwSize: number; th32ProcessID?: number; th32ParentProcessID?: number; szExeFile?: string }) => number =
    kernel32.func("__stdcall", "Process32FirstW", "int", ["intptr_t", koffi.inout(koffi.pointer(ENTRY))]);
  const Process32NextW: typeof Process32FirstW = kernel32.func("__stdcall", "Process32NextW", "int", ["intptr_t", koffi.inout(koffi.pointer(ENTRY))]);
  const CloseHandle: (handle: number) => number = kernel32.func("__stdcall", "CloseHandle", "int", ["intptr_t"]);
  const EnumWindows: (callback: (window: number, parameter: number) => number, parameter: number) => number =
    user32.func("__stdcall", "EnumWindows", "int", [koffi.pointer(EnumProc), "intptr_t"]);
  const IsWindowVisible: (window: number) => number = user32.func("__stdcall", "IsWindowVisible", "int", ["intptr_t"]);
  const IsIconic: (window: number) => number = user32.func("__stdcall", "IsIconic", "int", ["intptr_t"]);
  const GetWindowThreadProcessId: (window: number, pid: [number]) => number = user32.func("__stdcall", "GetWindowThreadProcessId", "uint32", ["intptr_t", outU32]);
  const GetWindowTextW: (window: number, text: Buffer, length: number) => number = user32.func("__stdcall", "GetWindowTextW", "int", ["intptr_t", "void *", "int"]);

  // S_FALSE (1) when this thread already joined the apartment.
  const apartment = CoInitializeEx(null, 0 /* COINIT_MULTITHREADED */);
  if (apartment < 0) throw new Error(`CoInitializeEx failed (${apartment})`);

  const pointerSize = koffi.sizeof("void *");
  /** Calls vtable slot `index` of a COM object. */
  function invoke(object: Pointer, index: number, type: KoffiModule.TypeObject, ...args: unknown[]): number {
    const table: Pointer = koffi.decode(object, "void *");
    const method: Pointer = koffi.decode(table, index * pointerSize, "void *");
    const result: number = koffi.call(method, type, object, ...args);
    return result;
  }
  const check = (result: number) => { if (result < 0) throw new Error(`COM call failed (0x${(result >>> 0).toString(16)})`); };
  const release = (object: Pointer | null) => { if (object !== null) invoke(object, 2, Release); };
  function get(object: Pointer, index: number): Pointer {
    const value: Out<Pointer> = [null];
    check(invoke(object, index, GetOut, value));
    if (value[0] === null) throw new Error("COM call returned no object");
    return value[0];
  }
  function readBstr(object: Pointer, index: number): string {
    const value: Out<Pointer> = [null];
    check(invoke(object, index, GetOut, value));
    if (value[0] === null) return "";
    try { return String(koffi.decode.string16(value[0])); }
    finally { SysFreeString(value[0]); }
  }
  function readNumber(object: Pointer, index: number): number {
    const value: [number] = [0];
    check(invoke(object, index, GetI32, value));
    return value[0];
  }

  function captureProcesses(): Set<number> {
    const pids = new Set<number>();
    const enumerator: Out<Pointer> = [null];
    check(CoCreateInstance(CLSID_MMDeviceEnumerator, null, 23 /* CLSCTX_ALL */, IID_IMMDeviceEnumerator, enumerator));
    if (enumerator[0] === null) return pids;
    let devices: Pointer | null = null;
    try {
      const collection: Out<Pointer> = [null];
      check(invoke(enumerator[0], 3, EnumAudioEndpoints, 1 /* eCapture */, 1 /* DEVICE_STATE_ACTIVE */, collection));
      devices = collection[0];
      if (devices === null) return pids;
      const count: [number] = [0];
      check(invoke(devices, 3, GetU32, count));
      for (let index = 0; index < count[0] && index < 64; index++) {
        let device: Pointer | null = null, manager: Pointer | null = null, sessions: Pointer | null = null;
        try {
          const item: Out<Pointer> = [null];
          check(invoke(devices, 4, ItemOut, index, item));
          device = item[0];
          if (device === null) continue;
          const activated: Out<Pointer> = [null];
          check(invoke(device, 3, Activate, IID_IAudioSessionManager2, 23, null, activated));
          manager = activated[0];
          if (manager === null) continue;
          sessions = get(manager, 5); // GetSessionEnumerator
          const total = readNumber(sessions, 3);
          for (let session = 0; session < total && session < 256; session++) {
            let control: Pointer | null = null, control2: Pointer | null = null;
            try {
              const value: Out<Pointer> = [null];
              check(invoke(sessions, 4, ItemOut, session, value));
              control = value[0];
              if (control === null) continue;
              const state: [number] = [0];
              if (invoke(control, 3, GetI32, state) < 0 || state[0] !== 1 /* AudioSessionStateActive */) continue;
              const second: Out<Pointer> = [null];
              if (invoke(control, 0, QueryInterface, IID_IAudioSessionControl2, second) < 0) continue;
              control2 = second[0];
              if (control2 === null) continue;
              const pid: [number] = [0];
              if (invoke(control2, 14, GetU32, pid) >= 0 && pid[0] > 0) pids.add(pid[0]);
            } catch { /* A session can disappear during enumeration. */ }
            finally { release(control2); release(control); }
          }
        } catch { /* A disconnected input must not hide other inputs. */ }
        finally { release(sessions); release(manager); release(device); }
      }
    } finally { release(devices); release(enumerator[0]); }
    return pids;
  }

  function processes(): Map<number, { executable: string; parent: number }> {
    const entries = new Map<number, { executable: string; parent: number }>();
    const snapshot = CreateToolhelp32Snapshot(2 /* TH32CS_SNAPPROCESS */, 0);
    if (snapshot === -1) return entries;
    try {
      const entry: { dwSize: number; th32ProcessID?: number; th32ParentProcessID?: number; szExeFile?: string } = { dwSize: koffi.sizeof(ENTRY) };
      for (let more = Process32FirstW(snapshot, entry); more && entries.size < 8192; more = Process32NextW(snapshot, entry)) {
        entries.set(entry.th32ProcessID ?? 0, { executable: entry.szExeFile ?? "", parent: entry.th32ParentProcessID ?? 0 });
      }
    } finally { CloseHandle(snapshot); }
    return entries;
  }

  let automation: Pointer | null = null;
  let walker: Pointer | null = null;
  // Address controls outside web documents only. Do not read page text,
  // selected tabs, conversation contents, or a browser's browsing history.
  function address(window: number, started: number): string {
    if (automation === null) {
      const created: Out<Pointer> = [null];
      check(CoCreateInstance(CLSID_CUIAutomation, null, 1 /* CLSCTX_INPROC_SERVER */, IID_IUIAutomation, created));
      automation = created[0];
      if (automation === null) return "";
      walker = get(automation, 14); // get_ControlViewWalker
    }
    if (walker === null) return "";
    const tree = walker;
    const root: Out<Pointer> = [null];
    check(invoke(automation, 6, ElementFromHandle, window, root));
    if (root[0] === null) return "";
    const queue: { element: Pointer; depth: number; toolbar: boolean }[] = [{ element: root[0], depth: 0, toolbar: false }];
    try {
      for (let visited = 0; visited < queue.length && visited < 80 && performance.now() - started < BUDGET_MS; visited++) {
        const item = queue[visited];
        const type = readNumber(item.element, 21); // get_CurrentControlType
        const className = readBstr(item.element, 30); // get_CurrentClassName
        if (type === DOCUMENT || type === LIST || type === TAB || readNumber(item.element, 38) /* get_CurrentIsOffscreen */
          || className === "Chrome_RenderWidgetHostHWND" || className === "MozillaContentWindowClass") continue;
        if (item.toolbar && type === EDIT && !readNumber(item.element, 35) /* get_CurrentIsPassword */) {
          const pattern: Out<Pointer> = [null];
          if (invoke(item.element, 14, PatternAs, VALUE_PATTERN, IID_IUIAutomationValuePattern, pattern) >= 0 && pattern[0] !== null) {
            let text = "";
            try { text = readBstr(pattern[0], 4); } finally { release(pattern[0]); }
            const url = safeUrl(text);
            if (url) return url;
          }
        }
        if (item.depth >= 5) continue;
        const toolbar = item.toolbar || type === TOOLBAR;
        const first: Out<Pointer> = [null];
        if (invoke(tree, 4, WalkOut, item.element, first) < 0) continue;
        let child = first[0];
        for (let index = 0; child !== null && index < 20 && performance.now() - started < BUDGET_MS; index++) {
          queue.push({ element: child, depth: item.depth + 1, toolbar });
          const next: Out<Pointer> = [null];
          if (invoke(tree, 6, WalkOut, child, next) < 0) break;
          child = next[0];
        }
      }
      return "";
    } finally { for (const item of queue) release(item.element); }
  }

  function documents(owner: number, started: number): MeetingDocument[] {
    const found: MeetingDocument[] = [];
    const title = Buffer.alloc(2048);
    EnumWindows((window) => {
      if (found.length >= 8 || performance.now() - started >= BUDGET_MS) return 0;
      const pid: [number] = [0];
      GetWindowThreadProcessId(window, pid);
      if (pid[0] !== owner || !IsWindowVisible(window) || IsIconic(window)) return 1;
      const length = GetWindowTextW(window, title, 1024);
      const document = { title: title.toString("utf16le", 0, Math.max(0, length) * 2), url: "" };
      try { document.url = address(window, started); } catch { /* Keep title matching if UI Automation is unavailable. */ }
      found.push(document);
      return 1;
    }, 0);
    return found;
  }

  return (nativeApps, browsers) => {
    try {
      const native = new Set(nativeApps.map(name => name.toLowerCase()));
      const browser = new Set(browsers.map(name => name.toLowerCase()));
      const active = captureProcesses();
      const table = processes();
      const seen = new Set<number>();
      const inputs: MeetingInputProcess[] = [];
      const started = performance.now();
      for (const input of active) {
        let pid = input, owner = 0, executable = "";
        for (let depth = 0, entry = table.get(pid); depth < 8 && entry; depth++, entry = table.get(pid)) {
          const name = entry.executable.toLowerCase();
          if (native.has(name)) { owner = pid; executable = entry.executable; break; }
          if (browser.has(name)) { owner = pid; executable = entry.executable; }
          if (entry.parent === pid || entry.parent === 0) break;
          pid = entry.parent;
        }
        if (owner === 0 || seen.has(owner)) continue;
        seen.add(owner);
        inputs.push({ executable, inputActive: true, documents: browser.has(executable.toLowerCase()) ? documents(owner, started) : [] });
      }
      return { supported: true, processes: inputs };
    } catch {
      // Audio services or enterprise policy may be unavailable.
      return { supported: false, processes: [] };
    }
  };
}

/** A reader bound to the calling thread, or null off Windows. Throws when COM cannot start. */
export function createMeetingActivityReader(): MeetingActivityReader | null {
  const koffi = loadKoffi();
  return koffi ? createReader(koffi) : null;
}
