import type * as Koffi from "koffi";
import { hresultError, loadKoffi, windowsNative } from "./index.js";

type FunctionPointer = ReturnType<Koffi.LibraryHandle["func"]>;
type Key = number | bigint;
export type Placeholder = { identity: string; synced: boolean; pinned: boolean };
export type Metadata = { identity: string; size: number; modified: string; folder: boolean; writable: boolean };
type Population = { name: string; metadata: Metadata }[];
type Populate = (identity: string, deliver: (entries: Population) => Promise<void>) => Promise<void>;
type Deletes = { allow(identity: string): boolean; completed(identity: string): void };
type Fetch = (identity: string, offset: number, length: number, deliver: (data: Buffer, offset: number) => Promise<void>) => Promise<void>;

// Cloud Files can call us while another call is in progress. Never block the
// JS thread waiting for the filter driver (including during disconnect).
function invoke(fn: FunctionPointer, ...args: unknown[]) {
  return new Promise<number>((resolve, reject) => {
    fn.async(...args, (error: Error | null, result: number) => error ? reject(error) : resolve(result));
  });
}
async function check(fn: FunctionPointer, ...args: unknown[]) {
  const result = await invoke(fn, ...args);
  if (result < 0) throw hresultError("Cloud Files", result);
}

// Name the callback once. Some Koffi versions reuse the preceding anonymous
// struct's pointer type for an anonymous prototype.
let callbackType: Koffi.TypeObject | undefined;

// cfapi.h, desktop targets x64 and arm64. Use explicit 64-bit LARGE_INTEGER
// and CF_*_KEY values, including when a key exceeds JS's safe integer range.
export function cloudLayouts(k: typeof Koffi) {
  const metadata = k.struct({
    created: "int64", accessed: "int64", written: "int64", changed: "int64", attributes: "uint32", padding: "uint32", size: "int64",
  });
  const create = k.struct({
    name: "str16", metadata, identity: "void *", length: "uint32", flags: "uint32", result: "int32", usn: "int64",
  });
  const registration = k.struct({
    size: "uint32", name: "str16", version: "str16", identity: "void *", length: "uint32",
    fileIdentity: "void *", fileLength: "uint32", provider: k.array("uint8", 16),
  });
  const info = k.struct({
    size: "uint32", connection: "int64", context: "void *", volume: "void *", dos: "void *", serial: "uint32",
    rootId: "int64", rootIdentity: "void *", rootLength: "uint32", fileId: "int64", fileSize: "int64",
    identity: "void *", length: "uint32", path: "void *", transfer: "int64", priority: "uint8",
    correlation: "void *", process: "void *", request: "int64",
  });
  const fetch = k.struct({ size: "uint32", padding: "uint32", flags: "uint32", offset: "int64", length: "int64" });
  const operation = k.struct({
    size: "uint32", type: "uint32", connection: "int64", transfer: "int64", correlation: "void *", status: "void *", request: "int64",
  });
  const transfer = k.struct({
    size: "uint32", padding: "uint32", flags: "uint32", status: "uint32", data: "void *", offset: "int64", length: "int64",
  });
  const acknowledgement = k.struct({ size: "uint32", padding: "uint32", flags: "uint32", status: "uint32" });
  const placeholders = k.struct({
    size: "uint32", padding: "uint32", flags: "uint32", status: "uint32", total: "int64",
    entries: k.pointer(create), count: "uint32", processed: "uint32",
  });
  const callback = callbackType ??= k.pointer(k.proto("__stdcall", "LWCloudFilesCallback", "void", ["void *", "void *"]));
  const callbackRecord = k.struct({ type: "uint32", callback });
  return { metadata, create, registration, info, fetch, operation, transfer, placeholders, acknowledgement, callback, callbackRecord };
}

function fileMetadata(entry: Metadata) {
  const date = Date.parse(entry.modified);
  const written = Number.isFinite(date) ? BigInt(date + 11644473600000) * 10000n : 0n;
  return { written, attributes: entry.folder ? 0x10 : entry.writable ? 0x80 : 1, size: entry.size };
}

function placeholder(name: string, entry: Metadata) {
  const identity = Buffer.from(entry.identity);
  // Mark the placeholder in sync. Leave subfolders unpopulated until Windows asks.
  return { name, metadata: fileMetadata(entry), identity, length: identity.length, flags: 2 };
}

export function cloudFiles(root: string, account: string) {
  const k = loadKoffi();
  const native = windowsNative();
  if (!k || !native || k.sizeof("void *") !== 8) throw new Error("Cloud Files requires 64-bit Windows.");
  const cf = k.load("cldapi.dll");
  const t = cloudLayouts(k);
  const register = cf.func("__stdcall", "CfRegisterSyncRoot", "int32", ["str16", k.pointer(t.registration), "void *", "uint32"]);
  const connect = cf.func("__stdcall", "CfConnectSyncRoot", "int32", ["str16", k.pointer(t.callbackRecord), "void *", "uint32", k.out(k.pointer("int64"))]);
  const disconnect = cf.func("int32 __stdcall CfDisconnectSyncRoot(int64)");
  const execute = cf.func("__stdcall", "CfExecute", "int32", [k.pointer(t.operation), k.pointer(t.transfer)]);
  const ack = cf.func("__stdcall", "CfExecute", "int32", [k.pointer(t.operation), k.pointer(t.acknowledgement)]);
  const enumerate = cf.func("__stdcall", "CfExecute", "int32", [k.pointer(t.operation), k.pointer(t.placeholders)]);
  const create = cf.func("__stdcall", "CfCreatePlaceholders", "int32", ["str16", k.pointer(t.create), "uint32", "uint32", "void *"]);
  const open = cf.func("int32 __stdcall CfOpenFileWithOplock(str16, uint32, _Out_ void **)");
  const close = cf.func("void __stdcall CfCloseHandle(void *)");
  const query = cf.func("int32 __stdcall CfGetPlaceholderInfo(void *, int, void *, uint32, void *)");
  const update = cf.func("__stdcall", "CfUpdatePlaceholder", "int32", [
    "void *", k.pointer(t.metadata), "void *", "uint32", "void *", "uint32", "uint32", "void *", "void *",
  ]);
  const hydrate = cf.func("int32 __stdcall CfHydratePlaceholder(void *, int64, int64, uint32, void *)");
  const pin = cf.func("int32 __stdcall CfSetPinState(void *, int, int, void *)");
  const handleOf = cf.func("void * __stdcall CfGetWin32HandleFromProtectedHandle(void *)");
  const disposition = k.load("kernel32.dll").func("int32 __stdcall SetFileInformationByHandle(void *, int, void *, uint32)");
  const convert = cf.func("int32 __stdcall CfConvertToPlaceholder(void *, void *, uint32, uint32, void *, void *)");
  const unregister = cf.func("int32 __stdcall CfUnregisterSyncRoot(str16)");
  const rootInfo = cf.func("int32 __stdcall CfGetSyncRootInfoByPath(str16, int, void *, uint32, void *)");
  const rootIdentity = Buffer.from("LegalStorage:" + account);
  const key: [Key] = [0];
  const callbacks: bigint[] = [];
  let onDemand = false;

  const ownsRoot = async () => {
    if (!native.isUnderCloudSyncRoot(root)) return false;
    const info = Buffer.alloc(8192);
    await check(rootInfo, root, 1, info, info.length, null);
    // CF_SYNC_ROOT_STANDARD_INFO ends in length and opaque registration bytes.
    if (info.readUInt32LE(1052) !== rootIdentity.length || !info.subarray(1056, 1056 + rootIdentity.length).equals(rootIdentity)) {
      throw new Error("A different provider owns this location.");
    }
    onDemand = info.readUInt16LE(12) === 2; // CF_POPULATION_POLICY_FULL
    return true;
  };

  async function withHandle<T>(path: string, write: boolean | "remove", action: (handle: bigint) => Promise<T>) {
    const out: [bigint | null] = [null];
    await check(open, path, write === "remove" ? 7 : write ? 3 : 0, out);
    if (!out[0]) throw new Error("Missing Cloud Files handle.");
    try { return await action(out[0]); }
    finally { close(out[0]); }
  }

  // Copy with decode, never k.view: Electron forbids external buffers, and
  // Koffi then aborts the whole server process instead of throwing.
  const identityOf = (info: { identity: bigint | null; length: number }) =>
    info.identity && info.length <= 4096 ? Buffer.from(k.decode(info.identity, "uint8", info.length)).toString() : "";

  const fetchCallback = (read: Fetch) => {
    return (infoPointer: bigint, parameters: bigint) => {
      // The pointers expire when the callback returns. Copy before any await.
      const info = k.decode(infoPointer, t.info);
      const range = k.decode(parameters, t.fetch);
      const identity = identityOf(info);
      const operation = { size: k.sizeof(t.operation), type: 0, connection: info.connection, transfer: info.transfer, request: info.request };
      const offset = Number(range.offset), length = Number(range.length);
      const deliver = (data: Buffer | null, start: number) => check(execute, operation, {
        size: k.sizeof(t.transfer), flags: 0, status: data ? 0 : 0xc000cf00, data, offset: start, length: data?.length ?? length,
      });
      void read(identity, offset, length, deliver).catch(() => deliver(null, offset)).catch(() => undefined);
    };
  };

  const populateCallback = (populate: Populate) => (infoPointer: bigint) => {
    const info = k.decode(infoPointer, t.info);
    const identity = identityOf(info);
    const operation = { size: k.sizeof(t.operation), type: 4, connection: info.connection, transfer: info.transfer, request: info.request };
    // Transfer the direct children, then mark only this directory populated.
    const deliver = (items: Population | null) => {
      const entries = items?.map(item => placeholder(item.name, item.metadata));
      return check(enumerate, operation, {
        size: k.sizeof(t.placeholders), flags: items ? 2 : 0, status: items ? 0 : 0xc000cf00,
        total: entries?.length ?? 0, entries: entries?.length ? entries : null, count: entries?.length ?? 0,
      });
    };
    void populate(identity, deliver).catch(() => deliver(null)).catch(() => undefined);
  };

  // A rename or an eviction is not a deletion. Pair a user-initiated
  // delete with its completion, ignoring undelete and failed operations.
  const deleting = new Map<Key, string>();
  const deleteCallback = (events: Deletes, completed: boolean) => (infoPointer: bigint, parameters: bigint) => {
    const info = k.decode(infoPointer, t.info);
    const identity = identityOf(info);
    if (completed) {
      const expected = deleting.get(info.transfer);
      deleting.delete(info.transfer);
      if (identity && identity === expected) events.completed(identity);
      return;
    }
    const flags = k.decode(parameters, t.acknowledgement).flags;
    const undelete = (flags & 2) !== 0;
    const allow = undelete || !identity || (!(flags & 1) && events.allow(identity));
    if (identity && allow && !undelete) deleting.set(info.transfer, identity);
    const operation = { size: k.sizeof(t.operation), type: 6, connection: info.connection, transfer: info.transfer, request: info.request };
    void check(ack, operation, { size: k.sizeof(t.acknowledgement), flags: 0, status: allow ? 0 : 0xc000cf00 })
      .catch(() => deleting.delete(info.transfer));
  };

  const releaseCallbacks = () => {
    deleting.clear();
    for (const callback of callbacks.splice(0)) k.unregister(callback);
  };

  return {
    ownsRoot,
    async start(read: Fetch, populate: Populate, deletes: Deletes) {
      const owned = await ownsRoot();
      if (!owned || !onDemand) {
        // FULL hydration, FULL population on access, root already populated.
        const policies = new Uint32Array([24, 2, 2, 0x100, 0, 0]);
        await check(register, root, {
          size: k.sizeof(t.registration), name: "LegalStorage", version: "1.0", identity: rootIdentity,
          length: rootIdentity.length, provider: Buffer.from("7ac04f2c267f574695b87f65ab902125", "hex"),
        }, policies, owned ? 7 : 6);
      }
      try {
        callbacks.push(k.register(fetchCallback(read), t.callback));
        callbacks.push(k.register(populateCallback(populate), t.callback));
        callbacks.push(k.register(deleteCallback(deletes, false), t.callback));
        callbacks.push(k.register(deleteCallback(deletes, true), t.callback));
        await check(connect, root, [
          { type: 0, callback: callbacks[0] }, // FETCH_DATA
          { type: 3, callback: callbacks[1] }, // FETCH_PLACEHOLDERS
          { type: 9, callback: callbacks[2] }, // NOTIFY_DELETE
          { type: 10, callback: callbacks[3] }, // NOTIFY_DELETE_COMPLETION
          { type: 0xffffffff, callback: null },
        ], null, 8, key);
      } catch (error) { releaseCallbacks(); throw error; }
    },
    async stop(remove: boolean) {
      if (callbacks.length) {
        await check(disconnect, key[0]);
        releaseCallbacks();
      }
      if (remove && await ownsRoot()) await check(unregister, root);
    },
    async create(parent: string, name: string, entry: Metadata) {
      await check(create, parent, placeholder(name, entry), 1, 1, null);
    },
    inspect: (path: string) => withHandle(path, false, async (handle): Promise<Placeholder | null> => {
      const buffer = Buffer.alloc(4096 + 32);
      const result = await invoke(query, handle, 0, buffer, buffer.length, null);
      if (result === -2147024520) return null; // ERROR_NOT_A_CLOUD_FILE
      if (result < 0) throw hresultError("CfGetPlaceholderInfo", result);
      const length = buffer.readUInt32LE(24);
      return { identity: buffer.subarray(28, 28 + length).toString(), synced: buffer.readUInt32LE(4) === 1, pinned: buffer.readUInt32LE(0) === 1 };
    }),
    // A pin expresses intent. Ask the filter for the missing ranges even
    // when the user has not opened the file since the latest revision.
    keepOffline: (path: string) => withHandle(path, false, handle => check(hydrate, handle, 0, -1, 0, null)),
    removeClean: (path: string, expected: string) => withHandle(path, "remove", async handle => {
      const current = Buffer.alloc(4096 + 32);
      await check(query, handle, 0, current, current.length, null);
      const identity = current.subarray(28, 28 + current.readUInt32LE(24)).toString();
      if (current.readUInt32LE(4) !== 1 || identity !== expected) throw new Error("Local changes pending.");
      // Delete by the locked handle, never by a path that could have been replaced.
      if (!await invoke(disposition, handleOf(handle), 21, new Uint32Array([0x11]), 4)) throw new Error("File still in use.");
    }),
    // Newer Windows builds invalidate an open handle once its pin changes, so
    // each step opens the file anew.
    refresh: async (path: string, entry: Metadata, pinned: boolean) => {
      const identity = Buffer.from(entry.identity);
      const setPin = (state: number) => withHandle(path, false, handle => check(pin, handle, state, 0, null));
      if (pinned) await setPin(0);
      // VERIFY_IN_SYNC prevents a concurrent save from being discarded.
      try {
        await withHandle(path, true, handle =>
          check(update, handle, fileMetadata(entry), identity, identity.length, null, 0, entry.folder ? 3 : 7, null, null));
      } finally { if (pinned) await setPin(1); }
    },
    commit: (path: string, entry: Metadata, existing: boolean, unchanged: () => Promise<boolean>) =>
      withHandle(path, true, async handle => {
        if (!await unchanged()) throw new Error("The file changed during upload.");
        const identity = Buffer.from(entry.identity);
        if (existing) await check(update, handle, null, identity, identity.length, null, 0, 2, null, null);
        else await check(convert, handle, identity, identity.length, 1, null, null);
      }),
  };
}
