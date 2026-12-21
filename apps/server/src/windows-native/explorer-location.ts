import { loadKoffi } from "./index.js";

// Microsoft "Integrate a Cloud Storage Provider": a per-user namespace
// backed by the system folder shortcut handler, not a custom shell DLL.
export function explorerLocation(account: string, root: string | null, icon: string) {
  const k = loadKoffi();
  if (!k || !/^[0-9a-f]{64}$/.test(account)) throw new Error("Missing Explorer integration.");
  const reg = k.load("advapi32.dll");
  const shell = k.load("shell32.dll");
  const set = reg.func("int32 __stdcall RegSetKeyValueW(intptr_t, str16, str16, uint32, void *, uint32)");
  const remove = reg.func("int32 __stdcall RegDeleteTreeW(intptr_t, str16)");
  const deleteValue = reg.func("int32 __stdcall RegDeleteKeyValueW(intptr_t, str16, str16)");
  const notify = shell.func("void __stdcall SHChangeNotify(int32, uint32, void *, void *)");
  const user = -2147483647;
  const id = "{2C4FC07A-7F26-4657-95B8-" + account.slice(0, 12) + "}";
  const base = "Software\\Classes\\CLSID\\" + id;
  const explorer = "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\";
  const namespace = explorer + "Desktop\\NameSpace\\" + id;
  const hidden = explorer + "HideDesktopIcons\\NewStartPanel";
  function check(code: number, allowMissing = false) {
    if (code && !(allowMissing && (code === 2 || code === 3))) throw new Error("Explorer registration failed (" + code + ")");
  }
  function value(path: string, name: string | null, data: number | string, expand = false) {
    const bytes = typeof data === "string" ? Buffer.from(data + "\0", "utf16le") : Buffer.alloc(4);
    if (typeof data === "number") bytes.writeUInt32LE(data);
    check(set(user, path, name, typeof data === "number" ? 4 : expand ? 2 : 1, bytes, bytes.length));
  }
  if (root) {
    value(base, null, "LegalStorage");
    value(base + "\\DefaultIcon", null, icon + ",0");
    value(base, "System.IsPinnedToNameSpaceTree", 1);
    value(base, "SortOrderIndex", 0x42);
    value(base + "\\InProcServer32", null, "%SystemRoot%\\System32\\shell32.dll", true);
    value(base + "\\Instance", "CLSID", "{0E5AAE11-A475-4c5b-AB00-C66DE400274E}");
    value(base + "\\Instance\\InitPropertyBag", "Attributes", 0x11);
    value(base + "\\Instance\\InitPropertyBag", "TargetFolderPath", root);
    value(base + "\\ShellFolder", "FolderValueFlags", 0x28);
    value(base + "\\ShellFolder", "Attributes", 0xf080004d);
    value(hidden, id, 1);
    value(namespace, null, "LegalStorage");
  } else {
    check(remove(user, namespace), true);
    check(remove(user, base), true);
    check(deleteValue(user, hidden, id), true);
  }
  notify(0x08000000, 0, null, null);
}
