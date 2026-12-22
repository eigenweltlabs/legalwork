/**
 * Direct Windows API calls for the desktop app and its embedded server.
 *
 * Every Windows fact LegalWork needs (cloud sync roots, mapped drives, offline pins, paste
 * keystrokes, power throttling, the focused window) is read here through
 * Koffi instead of starting PowerShell and compiling C# per request. Koffi is
 * loaded only on Windows; elsewhere `windowsNative()` is null and callers keep
 * their platform path. Each function is synchronous and cheap (microseconds
 * to a few milliseconds); none opens document contents.
 */
import { createRequire } from "node:module";
import { win32 } from "node:path";
import type * as KoffiModule from "koffi";

type Koffi = typeof KoffiModule;
type Pointer = NonNullable<unknown>;

export type WindowBounds = { x: number; y: number; width: number; height: number };
export type RegistryRoot = "HKCU" | "HKLM";

export type WindowsNative = {
  /** Subkey names of an existing registry key, or null when it does not exist. */
  registrySubkeys(root: RegistryRoot, key: string): string[] | null;
  /** A string value (REG_EXPAND_SZ expanded), or null when the key or value is missing or not a string. */
  registryString(root: RegistryRoot, key: string, name: string): string | null;
  /** Writes a string value (REG_SZ) for the signed-in user (HKCU), creating the key when missing. */
  setUserRegistryString(key: string, name: string, value: string): void;
  /** Deletes a value of the signed-in user (HKCU); already gone is fine. */
  deleteUserRegistryValue(key: string, name: string): void;
  /** The signed-in user's SID, e.g. `S-1-5-21-…`. */
  currentUserSid(): string;
  /** Cloud Files API: whether `path` lies under a registered sync root. Throws on unexpected errors. */
  isUnderCloudSyncRoot(path: string): boolean;
  /** Cloud Files API: mark one file or folder "Always keep on this device". Throws when Windows refuses. */
  pinCloudEntry(path: string): void;
  /** Sends Ctrl+V to the focused window. False when Windows rejected the input (e.g. a secure desktop). */
  sendPasteShortcut(): boolean;
  /** Opts a process out of EcoQoS and timer-resolution throttling. False when Windows refused. */
  keepProcessAtFullSpeed(pid: number): boolean;
  /** Bounds of the foreground window in physical pixels, or null when there is none. */
  foregroundWindowBounds(): WindowBounds | null;
  /** This sign-in's mapped network drives: each letter (`T:`) and the address Windows has for it, also while its server is away. */
  networkDrives(): { drive: string; address: string }[];
  /** Hides a file from Explorer (or shows it again). Whether it is so now; false when Windows refused or the file is gone. */
  setFileHidden(path: string, hidden: boolean): boolean;
};

const require = createRequire(import.meta.url);
let loaded: Koffi | null | undefined;

/** Koffi on Windows; null elsewhere or when the native module cannot load. */
export function loadKoffi(): Koffi | null {
  if (loaded !== undefined) return loaded;
  loaded = null;
  if (process.platform !== "win32") return loaded;
  try {
    const koffi: Koffi = require("koffi");
    loaded = koffi;
  } catch (error) {
    console.warn(`[windows-native] Windows API access is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return loaded;
}

// Predefined registry roots are sign-extended 32-bit handles.
const ROOTS: Record<RegistryRoot, number> = { HKCU: -2147483647, HKLM: -2147483646 };
const KEY_READ = 0x20019;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_MORE_DATA = 234;
const ERROR_NO_MORE_ITEMS = 259;
const ERROR_CONNECTION_UNAVAIL = 1201;
const FILE_ATTRIBUTE_HIDDEN = 0x2;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const REG_SZ = 1;
const REG_EXPAND_SZ = 2;
// HRESULT_FROM_WIN32 for: not under a sync root, file or path missing, and
// "invalid function" (no cloud filter attached to the volume).
// Not under a cloud root, file or path missing, or no Cloud Files support on the volume (a mapped network drive answers ERROR_NOT_SUPPORTED).
const NOT_A_SYNC_ROOT = new Set([-2147024506, -2147024894, -2147024893, -2147024895, -2147024846]);

/** `%NAME%` expansion as `ExpandEnvironmentStrings` does it; unknown names stay. */
export function expandEnvironment(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/%([^%]+)%/g, (text, name: string) => {
    const key = Object.keys(env).find(candidate => candidate.toLowerCase() === name.toLowerCase());
    const replacement = key === undefined ? undefined : env[key];
    return replacement ?? text;
  });
}

/** Whether `path` equals `root` or lies inside it (Windows rules, case-insensitive). */
export function windowsPathContains(root: string, path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!root.trim()) return false;
  let expanded = expandEnvironment(root, env);
  if (/^[A-Za-z]:?$/.test(expanded)) expanded = `${expanded[0]}:\\`;
  // [IO.Path]::IsPathRooted semantics: `\dir` and `C:dir` count as rooted.
  if (!win32.isAbsolute(expanded) && !/^[A-Za-z]:/.test(expanded)) return false;
  const trim = (value: string) => value.replace(/[\\/]+$/, "").toLowerCase();
  const base = trim(win32.resolve(expanded));
  const target = trim(path);
  return target === base || target.startsWith(`${base}\\`);
}

export function hresultError(operation: string, code: number): Error {
  return Object.assign(new Error(`${operation} failed with HRESULT 0x${(code >>> 0).toString(16).padStart(8, "0")}`), { code });
}

function createBindings(koffi: Koffi): WindowsNative {
  const kernel32 = koffi.load("kernel32.dll");
  const advapi32 = koffi.load("advapi32.dll");
  const user32 = koffi.load("user32.dll");
  let cldapi: KoffiModule.LibraryHandle | undefined;
  const cloudFiles = () => cldapi ??= koffi.load("cldapi.dll");
  let mpr: KoffiModule.LibraryHandle | undefined;

  const RECT = koffi.struct("LW_RECT", { left: "int32", top: "int32", right: "int32", bottom: "int32" });
  const KEYBDINPUT = koffi.struct("LW_KEYBDINPUT", { wVk: "uint16", wScan: "uint16", dwFlags: "uint32", time: "uint32", dwExtraInfo: "uintptr_t" });
  // MOUSEINPUT is the widest member and gives INPUT its real size (40 bytes on 64-bit).
  const MOUSEINPUT = koffi.struct("LW_MOUSEINPUT", { dx: "int32", dy: "int32", mouseData: "uint32", dwFlags: "uint32", time: "uint32", dwExtraInfo: "uintptr_t" });
  const INPUT = koffi.struct("LW_INPUT", { type: "uint32", u: koffi.union("LW_INPUT_UNION", { mi: MOUSEINPUT, ki: KEYBDINPUT }) });
  const THROTTLING = koffi.struct("LW_POWER_THROTTLING_STATE", { Version: "uint32", ControlMask: "uint32", StateMask: "uint32" });

  const CloseHandle: (handle: number) => number = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");
  const CreateFileW: (path: string, access: number, share: number, security: null, disposition: number, flags: number, template: number) => number =
    kernel32.func("intptr_t __stdcall CreateFileW(str16 path, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, intptr_t template)");
  const GetCurrentProcess: () => number = kernel32.func("intptr_t __stdcall GetCurrentProcess()");
  const GetLastError: () => number = kernel32.func("uint32 __stdcall GetLastError()");
  const GetLogicalDrives: () => number = kernel32.func("uint32 __stdcall GetLogicalDrives()");
  const GetFileAttributesW: (path: string) => number = kernel32.func("uint32 __stdcall GetFileAttributesW(str16 path)");
  const SetFileAttributesW: (path: string, attributes: number) => number = kernel32.func("int __stdcall SetFileAttributesW(str16 path, uint32 attributes)");
  const LocalFree: (memory: Pointer) => Pointer | null = kernel32.func("void * __stdcall LocalFree(void *memory)");
  const OpenProcess: (access: number, inherit: number, pid: number) => number = kernel32.func("intptr_t __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)");
  const SetProcessInformation: (process: number, informationClass: number, state: { Version: number; ControlMask: number; StateMask: number }, size: number) => number =
    kernel32.func("int __stdcall SetProcessInformation(intptr_t process, int informationClass, LW_POWER_THROTTLING_STATE *state, uint32 size)");

  const RegOpenKeyExW: (root: number, key: string, options: number, access: number, result: [number]) => number =
    advapi32.func("int32 __stdcall RegOpenKeyExW(intptr_t root, str16 key, uint32 options, uint32 access, _Out_ intptr_t *result)");
  const RegCloseKey: (key: number) => number = advapi32.func("int32 __stdcall RegCloseKey(intptr_t key)");
  const RegEnumKeyExW: (key: number, index: number, name: Buffer, length: [number], reserved: null, className: null, classLength: null, written: null) => number =
    advapi32.func("int32 __stdcall RegEnumKeyExW(intptr_t key, uint32 index, void *name, _Inout_ uint32 *length, void *reserved, void *className, void *classLength, void *written)");
  const RegQueryValueExW: (key: number, name: string, reserved: null, type: [number], data: Buffer | null, size: [number]) => number =
    advapi32.func("int32 __stdcall RegQueryValueExW(intptr_t key, str16 name, void *reserved, _Out_ uint32 *type, void *data, _Inout_ uint32 *size)");
  const RegSetKeyValueW: (root: number, key: string, name: string, type: number, data: Buffer, size: number) => number =
    advapi32.func("int32 __stdcall RegSetKeyValueW(intptr_t root, str16 key, str16 name, uint32 type, void *data, uint32 size)");
  const RegDeleteKeyValueW: (root: number, key: string, name: string) => number =
    advapi32.func("int32 __stdcall RegDeleteKeyValueW(intptr_t root, str16 key, str16 name)");
  const OpenProcessToken: (process: number, access: number, token: [number]) => number =
    advapi32.func("int __stdcall OpenProcessToken(intptr_t process, uint32 access, _Out_ intptr_t *token)");
  const GetTokenInformation: (token: number, informationClass: number, data: Buffer, size: number, written: [number]) => number =
    advapi32.func("int __stdcall GetTokenInformation(intptr_t token, int informationClass, void *data, uint32 size, _Out_ uint32 *written)");
  const ConvertSidToStringSidW: (sid: Pointer, text: [Pointer | null]) => number =
    advapi32.func("int __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)");

  const SendInput: (count: number, inputs: { type: number; u: { ki: { wVk: number; wScan: number; dwFlags: number; time: number; dwExtraInfo: number } } }[], size: number) => number =
    user32.func("uint32 __stdcall SendInput(uint32 count, LW_INPUT *inputs, int size)");
  const GetForegroundWindow: () => number = user32.func("intptr_t __stdcall GetForegroundWindow()");
  const GetWindowRect: (window: number, rect: { left?: number; top?: number; right?: number; bottom?: number }) => number =
    user32.func("int __stdcall GetWindowRect(intptr_t window, _Out_ LW_RECT *rect)");

  let CfGetSyncRootInfoByPath: ((path: string, infoClass: number, info: Buffer, length: number, returned: [number]) => number) | undefined;
  let CfSetPinState: ((handle: number, state: number, flags: number, overlapped: null) => number) | undefined;
  let WNetGetConnectionW: ((local: string, remote: Buffer, length: [number]) => number) | undefined;

  function withKey<T>(root: RegistryRoot, key: string, read: (handle: number) => T): T | null {
    const handle: [number] = [0];
    const status = RegOpenKeyExW(ROOTS[root], key, 0, KEY_READ, handle);
    if (status === ERROR_FILE_NOT_FOUND || status === ERROR_PATH_NOT_FOUND) return null;
    if (status !== ERROR_SUCCESS) throw Object.assign(new Error(`Could not open registry key (${status})`), { code: status });
    try { return read(handle[0]); }
    finally { RegCloseKey(handle[0]); }
  }

  let sid: string | undefined;
  const inputSize = koffi.sizeof(INPUT);
  const throttlingSize = koffi.sizeof(THROTTLING);
  const keyEvent = (wVk: number, dwFlags: number) => ({ type: 1, u: { ki: { wVk, wScan: 0, dwFlags, time: 0, dwExtraInfo: 0 } } });

  return {
    registrySubkeys(root, key) {
      return withKey(root, key, handle => {
        const names: string[] = [];
        const name = Buffer.alloc(512);
        for (let index = 0; ; index++) {
          const length: [number] = [256];
          const status = RegEnumKeyExW(handle, index, name, length, null, null, null, null);
          if (status === ERROR_NO_MORE_ITEMS) return names;
          if (status !== ERROR_SUCCESS) throw Object.assign(new Error(`Could not list registry key (${status})`), { code: status });
          names.push(name.toString("utf16le", 0, length[0] * 2));
        }
      });
    },

    registryString(root, key, name) {
      return withKey(root, key, handle => {
        let data = Buffer.alloc(1024);
        for (;;) {
          const type: [number] = [0];
          const size: [number] = [data.length];
          const status = RegQueryValueExW(handle, name, null, type, data, size);
          if (status === ERROR_MORE_DATA) { data = Buffer.alloc(size[0] + 2); continue; }
          if (status === ERROR_FILE_NOT_FOUND) return null;
          if (status !== ERROR_SUCCESS) throw Object.assign(new Error(`Could not read registry value (${status})`), { code: status });
          if (type[0] !== REG_SZ && type[0] !== REG_EXPAND_SZ) return null;
          const text = data.toString("utf16le", 0, size[0] - (size[0] % 2)).replace(/\0[\s\S]*$/, "");
          return type[0] === REG_EXPAND_SZ ? expandEnvironment(text) : text;
        }
      });
    },

    setUserRegistryString(key, name, value) {
      const data = Buffer.from(`${value}\0`, "utf16le");
      const status = RegSetKeyValueW(ROOTS.HKCU, key, name, REG_SZ, data, data.length);
      if (status !== ERROR_SUCCESS) throw Object.assign(new Error(`Could not write registry value (${status})`), { code: status });
    },

    deleteUserRegistryValue(key, name) {
      const status = RegDeleteKeyValueW(ROOTS.HKCU, key, name);
      if (status !== ERROR_SUCCESS && status !== ERROR_FILE_NOT_FOUND) throw Object.assign(new Error(`Could not delete registry value (${status})`), { code: status });
    },

    currentUserSid() {
      if (sid !== undefined) return sid;
      const token: [number] = [0];
      if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /* TOKEN_QUERY */, token)) throw new Error(`Could not open the process token (${GetLastError()})`);
      try {
        const data = Buffer.alloc(256);
        const written: [number] = [0];
        if (!GetTokenInformation(token[0], 1 /* TokenUser */, data, data.length, written)) throw new Error(`Could not read the process user (${GetLastError()})`);
        // TOKEN_USER starts with the PSID, which points into the same buffer.
        const user: Pointer = koffi.decode(data, "void *");
        const text: [Pointer | null] = [null];
        if (!ConvertSidToStringSidW(user, text) || text[0] === null) throw new Error(`Could not format the user SID (${GetLastError()})`);
        try { sid = String(koffi.decode.string16(text[0])); }
        finally { LocalFree(text[0]); }
        return sid;
      } finally { CloseHandle(token[0]); }
    },

    isUnderCloudSyncRoot(path) {
      CfGetSyncRootInfoByPath ??= cloudFiles().func("int32 __stdcall CfGetSyncRootInfoByPath(str16 path, int infoClass, void *info, uint32 length, _Out_ uint32 *returned)");
      // CF_SYNC_ROOT_BASIC_INFO is the 8-byte root file id; no document is opened.
      const result = CfGetSyncRootInfoByPath(win32.resolve(path), 0, Buffer.alloc(8), 8, [0]);
      if (result === 0) return true;
      if (NOT_A_SYNC_ROOT.has(result)) return false;
      throw hresultError("CfGetSyncRootInfoByPath", result);
    },

    pinCloudEntry(path) {
      CfSetPinState ??= cloudFiles().func("int32 __stdcall CfSetPinState(intptr_t handle, int state, uint32 flags, void *overlapped)");
      // Open the entry itself, without following reparse points. FILE_READ_DATA
      // is required by CfSetPinState; sharing preserves concurrent access.
      const handle = CreateFileW(win32.resolve(path), 0x1, 0x7, null, 3 /* OPEN_EXISTING */, 0x02200000 /* BACKUP_SEMANTICS | OPEN_REPARSE_POINT */, 0);
      if (handle === -1) throw Object.assign(new Error(`Could not open ${win32.basename(path)} (${GetLastError()})`), { code: "EOPEN" });
      try {
        const result = CfSetPinState(handle, 1 /* CF_PIN_STATE_PINNED */, 0, null);
        if (result !== 0) throw hresultError("CfSetPinState", result);
      } finally { CloseHandle(handle); }
    },

    sendPasteShortcut() {
      const inputs = [keyEvent(0x11, 0), keyEvent(0x56, 0), keyEvent(0x56, 2), keyEvent(0x11, 2)];
      return SendInput(inputs.length, inputs, inputSize) === inputs.length;
    },

    keepProcessAtFullSpeed(pid) {
      const handle = OpenProcess(0x0200 /* PROCESS_SET_INFORMATION */, 0, pid);
      if (!handle) return false;
      try {
        // EXECUTION_SPEED (never EcoQoS) | IGNORE_TIMER_RESOLUTION, both off.
        return SetProcessInformation(handle, 4 /* ProcessPowerThrottling */, { Version: 1, ControlMask: 0x1 | 0x4, StateMask: 0 }, throttlingSize) !== 0;
      } finally { CloseHandle(handle); }
    },

    foregroundWindowBounds() {
      const window = GetForegroundWindow();
      if (!window) return null;
      const rect: { left?: number; top?: number; right?: number; bottom?: number } = {};
      if (!GetWindowRect(window, rect)) return null;
      const { left = 0, top = 0, right = 0, bottom = 0 } = rect;
      return { x: left, y: top, width: right - left, height: bottom - top };
    },

    networkDrives() {
      WNetGetConnectionW ??= (mpr ??= koffi.load("mpr.dll")).func("uint32 __stdcall WNetGetConnectionW(str16 local, void *remote, _Inout_ uint32 *length)");
      const drives: { drive: string; address: string }[] = [];
      const letters = GetLogicalDrives();
      for (let index = 0; index < 26; index++) {
        if (!(letters & (1 << index))) continue;
        const drive = `${String.fromCharCode(65 + index)}:`;
        let remote = Buffer.alloc(1024);
        for (;;) {
          // In characters; a local drive answers ERROR_NOT_CONNECTED.
          const length: [number] = [remote.length / 2];
          const status = WNetGetConnectionW(drive, remote, length);
          if (status === ERROR_MORE_DATA) { remote = Buffer.alloc((length[0] + 1) * 2); continue; }
          if (status === ERROR_SUCCESS || status === ERROR_CONNECTION_UNAVAIL) drives.push({ drive, address: remote.toString("utf16le").replace(/\0[\s\S]*$/, "") });
          break;
        }
      }
      return drives;
    },

    setFileHidden(path, hidden) {
      const attributes = GetFileAttributesW(path) >>> 0;
      if (attributes === INVALID_FILE_ATTRIBUTES) return false;
      if (Boolean(attributes & FILE_ATTRIBUTE_HIDDEN) === hidden) return true;
      // NORMAL stands alone: it is what a file without any other attribute has.
      const next = hidden ? (attributes & ~FILE_ATTRIBUTE_NORMAL) | FILE_ATTRIBUTE_HIDDEN : (attributes & ~FILE_ATTRIBUTE_HIDDEN) || FILE_ATTRIBUTE_NORMAL;
      return SetFileAttributesW(path, next >>> 0) !== 0;
    },
  };
}

let bindings: WindowsNative | null | undefined;

/** Windows API functions, or null on other platforms or when Koffi cannot load. */
export function windowsNative(): WindowsNative | null {
  if (bindings !== undefined) return bindings;
  const koffi = loadKoffi();
  bindings = null;
  if (!koffi) return bindings;
  try { bindings = createBindings(koffi); }
  catch (error) {
    console.warn(`[windows-native] Could not bind Windows functions: ${error instanceof Error ? error.message : String(error)}`);
  }
  return bindings;
}
