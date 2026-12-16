import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "../errors.js";
import { findEntry } from "./common.js";
import { nativeDisplayPath, nativeDriveAdapter, nativeSegment, type DriveDriver, type DriveItem } from "./native-drive.js";
import { transferEntry } from "./transfer.js";

function fixture() {
  const root: DriveItem = { id: "root", name: "Drive", folder: true, parents: [], size: 0, version: '"1"', contentType: "folder" };
  const items = new Map<string, DriveItem>([[root.id, root]]);
  const content = new Map<string, Buffer>();
  const mutations: string[] = [];
  const add = (id: string, name: string, parent = "root", folder = false, exported = false) => {
    const item = { ...root, id, name, parents: [parent], folder, exported, contentType: "text/plain", size: 7 };
    items.set(id, item); content.set(id, Buffer.from(`data:${id}`)); return item;
  };
  const get = async (id: string) => { const item = items.get(id); if (!item) throw new ApiError(404, "storage_not_found", "Missing"); return { ...item }; };
  const driver: DriveDriver = { root, namespace: "fixture:account:root", get,
    children: async (id, cursor) => { const children = [...items.values()].filter((item) => item.parents.includes(id)); const offset = Number(cursor ?? "0"); return { items: children.slice(offset, offset + 1), ...(offset + 1 < children.length ? { nextCursor: String(offset + 1) } : {}) }; },
    download: async (item) => new Response(Uint8Array.from(content.get(item.id) ?? Buffer.alloc(0))),
    upload: async (parent, name, current, source) => { mutations.push(`upload:${name}`); const item = current ?? add(String(items.size), name, parent.id); content.set(item.id, typeof source === "string" ? await readFile(source) : source); },
    mkdir: async (parent, name) => { mutations.push(`mkdir:${name}`); add(String(items.size), name, parent.id, true); },
    rename: async (item, parent, name) => { mutations.push(`rename:${name}`); items.set(item.id, { ...item, parents: [parent.id], name }); },
    remove: async (item) => { mutations.push(`delete:${item.id}`); items.delete(item.id); },
  };
  return { adapter: nativeDriveAdapter(driver), driver, items, add, mutations };
}
describe("native drive identities and source capabilities", () => {
  test("folder creation rejects an existing identity as a new name without provider mutations", async () => {
    const { adapter, add, mutations } = fixture();
    const tax = add("tax", "Tax", "root", true);
    const folder = add("existing", "Fragebogen Steuerliche Erfassung", tax.id, true);
    await expect(adapter.mkdir(`${nativeSegment(tax)}/${nativeSegment(folder)}`)).rejects.toMatchObject({ code: "invalid_storage_name" });
    expect(mutations).toEqual([]);
    await adapter.mkdir(`${nativeSegment(tax)}/${nativeSegment(folder)}/Versandbestätigung`);
    expect(mutations).toEqual(["mkdir:Versandbestätigung"]);
  });
  test("parallel identity lookups are bounded and still support ordinary name paths", async () => {
    const run = fixture(); run.driver.parallelMetadata = true;
    let parent = "root";
    const segments: string[] = [];
    for (let index = 0; index < 18; index++) {
      const folder = run.add(`folder-${index}`, `Folder ${index}`, parent, true);
      parent = folder.id; segments.push(nativeSegment(folder));
    }
    const file = run.add("leaf", "Leaf.txt", parent);
    const get = run.driver.get;
    let active = 0, maximum = 0;
    run.driver.get = async id => {
      active++; maximum = Math.max(maximum, active);
      try { await new Promise<void>(resolve => setImmediate(resolve)); return await get(id); }
      finally { active--; }
    };
    expect((await run.adapter.list(segments.join("/"))).entries[0].id).toBe(file.id);
    expect(maximum).toBe(8);
    expect((await run.adapter.read(`${segments.join("/")}/Leaf.txt`)).data.toString()).toBe("data:leaf");
  });
  test("parallel lookups validate parent edges before exposing a later provider error or file contents", async () => {
    const run = fixture(); run.driver.parallelMetadata = true;
    const folder = run.add("outside", "Outside", "different-root", true);
    const secret = run.add("secret", "Secret.txt", folder.id);
    const get = run.driver.get;
    run.driver.get = async id => { if (id === secret.id) throw new ApiError(403, "private_metadata", "Private metadata"); return get(id); };
    let downloads = 0; run.driver.download = async () => { downloads++; return new Response("secret"); };
    await expect(run.adapter.read(`${nativeSegment(folder)}/${nativeSegment(secret)}`)).rejects.toMatchObject({ code: "storage_not_found" });
    expect(downloads).toBe(0); expect(run.mutations).toEqual([]);
  });
  test("native copies recheck source membership and destination collisions before invoking the provider", async () => {
    const { driver, add, mutations } = fixture();
    const source = add("native", "Report.docx", "root", false, true), folder = add("archive", "Archive", "root", true);
    driver.copyFile = async (item, parent, name) => { mutations.push(`copy:${item.id}:${parent.id}:${name}`); };
    const adapter = nativeDriveAdapter(driver);
    await adapter.copyFile!(`${nativeSegment(source)}`, `${nativeSegment(folder)}/Report.docx`);
    expect(mutations).toEqual(["copy:native:archive:Report.docx"]);
    add("existing", "Taken.docx", folder.id);
    await expect(adapter.copyFile!(nativeSegment(source), `${nativeSegment(folder)}/Taken.docx`)).rejects.toMatchObject({ code: "storage_conflict" });
    const outside = add("outside", "Secret.txt", "different-root");
    await expect(adapter.copyFile!(nativeSegment(outside), `${nativeSegment(folder)}/Secret.txt`)).rejects.toMatchObject({ status: 404 });
    await expect(adapter.copyFile!(nativeSegment(source), `${nativeSegment(folder)}/${nativeSegment(source)}`)).rejects.toMatchObject({ code: "invalid_storage_name" });
    expect(mutations).toHaveLength(1);
  });
  test("providers without a rename token resolver still require a strong conditional version", async () => {
    const run = fixture(); const folder = run.add("folder", "Folder", "root", true);
    run.items.set(folder.id, { ...folder, version: "sha256:7" });
    await expect(run.adapter.rename!(nativeSegment(folder), "Renamed", "folder")).rejects.toMatchObject({ code: "storage_conditional_write_unsupported" });
    expect(run.mutations).toEqual([]);
  });
  test("read-only sources cannot use a conditional token resolver to bypass their restriction", async () => {
    const run = fixture(); const folder = run.add("folder", "Folder", "root", true);
    run.items.set(folder.id, { ...folder, readOnly: true });
    let tokens = 0; run.driver.conditionalVersion = async () => { tokens++; return '"version"'; };
    await expect(run.adapter.rename!(nativeSegment(folder), "Renamed", "folder")).rejects.toMatchObject({ code: "storage_read_only" });
    expect(tokens).toBe(0); expect(run.mutations).toEqual([]);
  });
  test("deletion rejects read-only sources and providers without safe versions before any mutation", async () => {
    for (const folder of [false, true]) for (const readOnly of [false, true]) {
      const run = fixture(); const item = run.add("source", "Source", "root", folder);
      run.items.set(item.id, { ...item, version: "sha256:7", readOnly });
      let tokens = 0;
      if (readOnly) run.driver.conditionalVersion = async () => { tokens++; return '"safe-version"'; };
      const deletion = folder ? run.adapter.deleteFolder!(nativeSegment(item), true) : run.adapter.deleteFile!(nativeSegment(item));
      await expect(deletion).rejects.toMatchObject({ code: readOnly ? "storage_read_only" : "storage_conditional_write_unsupported" });
      expect(tokens).toBe(0); expect(run.mutations).toEqual([]);
    }
  });
  test("nonrecursive cleanup refuses nonempty folders before token lookup or deletion", async () => {
    const run = fixture(); const folder = run.add("folder", "Folder", "root", true);
    run.add("child", "Child.txt", folder.id);
    let tokens = 0; run.driver.conditionalVersion = async () => { tokens++; return '"safe-version"'; };
    await expect(run.adapter.deleteFolder!(nativeSegment(folder), false)).rejects.toMatchObject({ code: "storage_conflict" });
    expect(tokens).toBe(0); expect(run.mutations).toEqual([]);
  });
  test("same-name files remain distinct and plain names reject ambiguity across pages", async () => {
    const { adapter, add } = fixture(); const first = add("a", "same.txt"), second = add("b", "same.txt");
    const page = await adapter.list(""); const next = await adapter.list("", page.nextCursor);
    expect(page.entries[0].name).toBe(next.entries[0].name); expect(page.entries[0].path).not.toBe(next.entries[0].path);
    expect((await adapter.read(nativeSegment(first))).data.toString()).toBe("data:a");
    expect((await adapter.read(nativeSegment(second))).data.toString()).toBe("data:b");
    await expect(adapter.read("same.txt")).rejects.toMatchObject({ code: "storage_ambiguous_path" });
    await expect(findEntry(adapter, "same.txt")).rejects.toMatchObject({ code: "storage_ambiguous_path" });
  });
  test("ID paths cannot escape the configured root or bypass parent membership", async () => {
    const { adapter, add } = fixture(); const folder = add("folder", "Folder", "root", true); const outside = add("outside", "secret.txt", "another-root");
    await expect(adapter.read(nativeSegment(outside))).rejects.toMatchObject({ status: 404 });
    await expect(adapter.read(`${nativeSegment(folder)}/${nativeSegment(outside)}`)).rejects.toMatchObject({ status: 404 });
  });
  test("project references survive renames and reject moved-out or account-switched folders", async () => {
    const { adapter, add, items } = fixture(); const folder = add("folder", "Old", "root", true);
    const reference = await adapter.folderReference!(nativeSegment(folder)); items.set(folder.id, { ...folder, name: "New" });
    expect(await adapter.resolveFolder!(reference)).toBe(nativeSegment({ ...folder, name: "New" }));
    await expect(adapter.resolveFolder!({ ...reference, namespace: "another-account" })).rejects.toMatchObject({ code: "storage_namespace_changed" });
    items.set(folder.id, { ...folder, parents: ["missing"] }); await expect(adapter.resolveFolder!(reference)).rejects.toMatchObject({ status: 404 });
  });
  test("exported native documents can be edited locally but cannot replace the native source", async () => {
    const { adapter, add, mutations } = fixture(); const native = add("doc", "Notes.docx", "root", false, true); const path = nativeSegment(native);
    expect((await adapter.read(path)).writable).toBe(false); expect((await adapter.read(path)).exported).toBe(true);
    await expect(adapter.write(path, Buffer.from("edit"), "text/plain", { version: '"1"' })).rejects.toMatchObject({ code: "storage_export_read_only" });
    expect(mutations).toHaveLength(0);
  });
  test("conditional saves reject changed versions before mutating", async () => {
    const { adapter, add, mutations } = fixture(); const file = add("file", "File.txt");
    await expect(adapter.write(nativeSegment(file), Buffer.from("edit"), "text/plain", { version: '"old"' })).rejects.toMatchObject({ code: "storage_conflict" });
    expect(mutations).toHaveLength(0);
    await adapter.write(nativeSegment(file), Buffer.from("edit"), "text/plain", { version: '"1"' }); expect(mutations).toEqual(["upload:File.txt"]);
  });
  test("streams large downloads while inline reads remain bounded", async () => {
    const { driver, add } = fixture(); const file = add("large", "Large.bin");
    driver.download = async () => { let remaining = 52; return new Response(new ReadableStream({ pull(controller) { if (!remaining--) { controller.close(); return; } controller.enqueue(new Uint8Array(1024 * 1024)); } })); };
    const adapter = nativeDriveAdapter(driver); const directory = await mkdtemp(join(tmpdir(), "native-drive-"));
    try {
      expect((await adapter.download(nativeSegment(file), join(directory, "large"))).size).toBe(52 * 1024 * 1024);
      await expect(adapter.read(nativeSegment(file))).rejects.toMatchObject({ code: "storage_file_too_large" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("copies use display filenames and folder names instead of opaque identity segments", async () => {
    const source = fixture(), target = fixture(); const folder = source.add("folder", "Folder", "root", true); source.add("file", "Report.docx", folder.id, false, true);
    const result = await transferEntry(source.adapter, target.adapter, { path: nativeSegment(folder), kind: "folder", destinationId: "target", destinationPath: "", mode: "copy" }, false);
    expect(result).toBe("Folder"); expect(target.mutations).toEqual(["mkdir:Folder", "upload:Report.docx"]);
  });
  test("cross-source moves cannot delete native originals after exporting", async () => {
    const source = fixture(), target = fixture(); const file = source.add("native", "Report.docx", "root", false, true);
    await expect(transferEntry(source.adapter, target.adapter, { path: nativeSegment(file), kind: "file", destinationId: "target", destinationPath: "", mode: "move" }, false)).rejects.toMatchObject({ code: "storage_export_read_only" });
    expect(source.mutations).toHaveLength(0); expect(target.mutations).toHaveLength(0);
  });
});

test("a native drive path reads as its folders' names", () => {
  const path = [nativeSegment({ id: "legalwork:google:drives", name: "Shared drives" }), nativeSegment({ id: "0AEKaXtgTaZpaUk9PVA", name: "Drive" }), nativeSegment({ id: "folder-1", name: "Sales" })].join("/");
  expect(nativeDisplayPath(path)).toEqual(["Shared drives", "Drive", "Sales"]);
  expect(nativeDisplayPath("Mandate/Acme/")).toEqual(["Mandate", "Acme"]);
});

test("Back Office follows a native folder after rename and refuses a different account namespace", async()=>{
  const { RecordFolders } = await import("./record-folders.js");
  const { adapterBindings } = await import("./service.js");
  const { openSqlite } = await import("../runtime-db.js");
  const { memoryBackOfficeAuditStorage } = await import("../back-office/audit-storage.js");
  const { BackOfficeStore } = await import("../back-office/store.js");
  const { FolderDirectory } = await import("../back-office/folder-directory.js");
  const { backOfficeTestConfig } = await import("../back-office/config.test-support.js");
  const root=await mkdtemp(join(tmpdir(),"filing-native-"));
  const store=new BackOfficeStore(await openSqlite(":memory:"),memoryBackOfficeAuditStorage());
  try {
    const actor={userId:"local",edit:true,model:true,finance:true};
    const dir=new FolderDirectory(store,"local",actor);
    const connection:import("./store.js").StoredStorage={id:"storage-1",name:"Shared drive",workspaceId:"demo",readOnly:false,enabled:true,
      updatedAt:0,secrets:{},config:{kind:"webdav",endpoint:"https://drive.invalid",username:""}};
    const {driver,adapter,add,items}=fixture();
    const picked=add("stable","Original","root",true);
    adapterBindings.set(connection,async()=>adapter);
    const service=new RecordFolders(backOfficeTestConfig(root),dir,async()=>connection,async()=>{throw new Error("No LegalStorage");});
    const parent=store.saveRecord("local",actor,{objectId:"clients",revision:0,values:{name:"Sample"}});
    const ref=await service.capture({storageId:connection.id,path:nativeSegment(picked)});
    dir.attach(parent,dir.field(parent),ref,"private");
    items.set(picked.id,{...picked,name:"Renamed"});
    expect((await service.list(parent.id))[0].folder).toMatchObject({name:"Renamed",kind:"cloud",private:true});
    adapterBindings.set(connection,async()=>nativeDriveAdapter({...driver,namespace:"other-account"}));
    expect((await service.list(parent.id))[0].folder).toBeUndefined();
  } finally {store.close();await rm(root,{recursive:true,force:true});}
});
