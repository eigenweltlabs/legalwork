import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defaultBackOfficeModel, type BackOfficeModel } from "../back-office/schema.js";
import { APP_ISSUE_CODES, validateAppFolder, type AppValidation } from "./validate.js";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

type Files = Record<string, string | null>;
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16"/></svg>';
const manifest = (extra: Record<string, unknown> = {}) => JSON.stringify({
  id: "demo-app", name: "Demo", version: "1.0.0", runtime: 1, permissions: { backOffice: { read: ["matters"], write: [] } }, ...extra,
}, null, 2);
const APP = `import { Page, RecordTable } from "@legalwork/app-kit";

export default function App() {
  return <Page title="Matters"><RecordTable object="matters" columns={["name", "status"]} /></Page>;
}
`;
const BASE: Files = { "app.json": manifest(), "icon.svg": ICON, "src/App.tsx": APP };

async function folder(files: Files): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "legalwork-app-validate-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue;
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const check = async (files: Files, model: BackOfficeModel | null = defaultBackOfficeModel()) =>
  validateAppFolder(await folder({ ...BASE, ...files }), { model });
const codes = (result: AppValidation) => result.issues.map((each) => each.code);
const covered = new Set<string>();
/** The issues of `code` that a fixture produced; the fixture must produce at least one. */
function found(result: AppValidation, code: string) {
  const matching = result.issues.filter((each) => each.code === code);
  expect(matching.length, `${code} in ${JSON.stringify(result.issues, null, 2)}`).toBeGreaterThan(0);
  covered.add(code);
  for (const each of matching) {
    expect(each.severity).toBe(APP_ISSUE_CODES[code as keyof typeof APP_ISSUE_CODES].severity);
    expect(each.message.length).toBeGreaterThan(0);
  }
  return matching;
}

describe("checking an app folder", () => {
  test("a valid app passes with its bundle, icon and a digest of exactly its files", async () => {
    const root = await folder(BASE);
    const result = await validateAppFolder(root, { model: defaultBackOfficeModel() });
    expect(result.issues).toEqual([]);
    if (!result.ok) throw new Error("not ok");
    expect(result.manifest).toMatchObject({ id: "demo-app", entry: "src/App.tsx", icon: "icon.svg", surfaces: ["page"] });
    expect(result.files.map((file) => file.path)).toEqual(["app.json", "icon.svg", "src/App.tsx"]);
    expect(result.icon).toBe(ICON);
    expect(result.bundle).toContain('__legalworkApp.define("src/App.tsx", function (require, module, exports) {');
    expect(result.bundle).toContain('__legalworkApp.json("app.json", ');
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);

    // The same files are the same digest; a hidden or left-out file changes nothing; a changed file changes it.
    await writeFile(join(root, ".DS_Store"), "x");
    expect((await validateAppFolder(root, { model: null })).digest).toBe(result.digest);
    await writeFile(join(root, "src/App.tsx"), APP.replace("Matters", "All matters"));
    expect((await validateAppFolder(root, { model: null })).digest).not.toBe(result.digest);
  });

  test("folder_missing, manifest_missing, manifest_invalid", async () => {
    found(await validateAppFolder(join(tmpdir(), "legalwork-no-such-app-folder"), { model: null }), "folder_missing");
    found(await check({ "app.json": null }), "manifest_missing");
    expect(found(await check({ "app.json": "{ id: 1 }" }), "manifest_invalid")).toHaveLength(1);
    const invalid = found(await check({ "app.json": manifest({ id: "Demo App", colour: "red" }) }), "manifest_invalid");
    expect(invalid.map((each) => each.message).join("\n")).toContain("app.json: id:");
    // One issue per problem, at its line, with the field's description as the hint.
    expect(invalid.find((each) => each.message.includes("id:"))).toMatchObject({ file: "app.json", line: 2, hint: expect.stringContaining("Stable ID") });
    expect(invalid.some((each) => each.message.includes("colour"))).toBe(true);
  });

  test("entry_missing, entry_default_export", async () => {
    found(await check({ "app.json": manifest({ entry: "src/Main.tsx" }) }), "entry_missing");
    found(await check({ "src/App.tsx": "export function App() { return null; }\n" }), "entry_default_export");
    // Re-exported as default from another module: fine.
    const reexported = await check({ "src/App.tsx": 'export { default } from "./Main";\n', "src/Main.tsx": APP });
    expect(codes(reexported)).toEqual([]);
  });

  test("icon_missing, icon_invalid, icon_not_square", async () => {
    found(await check({ "icon.svg": null }), "icon_missing");
    for (const icon of [
      "<svg xmlns=\"http://www.w3.org/2000/svg\"><path d=\"M0 0\"/></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><script>alert(1)</script></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" onload=\"alert(1)\"/>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><foreignObject/></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\" viewBox=\"0 0 24 24\"><use xlink:href=\"https://example.com/a.svg#x\"/></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><style>@import url(https://example.com/a.css);</style></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><rect fill=\"url(https://example.com/p)\"/></svg>",
      "<!DOCTYPE svg [<!ENTITY x \"y\">]><svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"/>",
      "<svg viewBox=\"0 0 24 24\"><path></svg>",
      "<html/>",
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><!--${"x".repeat(200 * 1024)}--></svg>`,
      // A picture is embedded, never fetched; and only a picture.
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\"><image href=\"https://example.com/logo.png\" width=\"512\" height=\"512\"/></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\"><image href=\"data:image/svg+xml;base64,PHN2Zy8+\" width=\"512\" height=\"512\"/></svg>",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\"><a href=\"data:image/png;base64,iVBORw0KGgo=\"><rect width=\"512\" height=\"512\"/></a></svg>",
    ]) {
      const result = await check({ "icon.svg": icon });
      expect(result.ok, icon.slice(0, 120)).toBe(false);
      found(result, "icon_invalid");
    }
    // A reference inside the file is fine.
    expect(codes(await check({ "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><path id="p" d="M0 0"/></defs><use href="#p"/></svg>' }))).toEqual([]);
    const wide = await check({ "icon.svg": ICON.replace("0 0 24 24", "0 0 24 12") });
    expect(wide.ok).toBe(true);
    found(wide, "icon_not_square");
  });

  test("an icon in the surrounding colour is a glyph; one with colours, gradients or a picture of its own is a full app icon", async () => {
    const style = async (icon: string) => {
      const result = await check({ "icon.svg": icon });
      expect(result.ok, icon.slice(0, 120)).toBe(true);
      return result.iconStyle;
    };
    const svg = (body: string, attributes = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"${attributes}>${body}</svg>`;
    expect(await style(ICON)).toBe("glyph");
    // Exported in plain black, or with no paint at all: still one shape in one colour.
    expect(await style(svg('<path d="M96 96h320v320H96z" fill="#000"/><path d="M0 0h10" stroke="black"/>'))).toBe("glyph");
    expect(await style(svg('<circle cx="256" cy="256" r="120"/>'))).toBe("glyph");
    expect(await style(svg('<path d="M0 0h512" style="stroke: currentColor; fill: none"/>'))).toBe("glyph");
    // Its own colours.
    expect(await style(svg('<rect width="512" height="512" fill="#1f4fd8"/><path d="M152 256h208" stroke="#fff" stroke-width="40"/>'))).toBe("full");
    expect(await style(svg('<rect width="512" height="512" style="fill: rgb(20 80 200)"/>'))).toBe("full");
    expect(await style(svg('<style>.tile { fill: #0a7f55; }</style><rect class="tile" width="512" height="512"/>'))).toBe("full");
    expect(await style(svg('<defs><linearGradient id="g"><stop offset="0" stop-color="currentColor"/></linearGradient></defs><rect width="512" height="512" fill="url(#g)"/>'))).toBe("full");
    // The member's logo, embedded as data.
    const picture = await check({ "icon.svg": svg('<rect width="512" height="512" fill="#fff"/><image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" x="96" y="96" width="320" height="320"/>') });
    expect([picture.ok, picture.iconStyle, codes(picture)]).toEqual([true, "full", []]);
    // Letters are drawn in whatever font the computer has: allowed, with a word about it.
    const lettered = await check({ "icon.svg": svg('<rect width="512" height="512" fill="#1f4fd8"/><text x="256" y="300" fill="#fff">KYC</text>') });
    expect([lettered.ok, lettered.iconStyle]).toEqual([true, "full"]);
    expect(found(lettered, "icon_text")[0]?.hint).toContain("path");
  });

  test("path_invalid, package_too_large, file_ignored", async () => {
    found(await check({ "src/my file.ts": "export const x = 1;\n" }), "path_invalid");
    const many: Files = {};
    for (let index = 0; index < 201; index++) many[`notes/${String(index).padStart(3, "0")}.md`] = "note";
    found(await check(many), "package_too_large");

    const root = await folder({ ...BASE, "logo.png": "png", "node_modules/left-pad/index.js": "module.exports = 1;", "src/broken.json": "{ nope" });
    await symlink(join(root, "src/App.tsx"), join(root, "src/Link.tsx"));
    const result = await validateAppFolder(root, { model: defaultBackOfficeModel() });
    expect(result.ok).toBe(true);
    expect(found(result, "file_ignored").map((each) => each.file).sort()).toEqual(["logo.png", "node_modules", "src/Link.tsx", "src/broken.json"]);
    expect(result.files.map((file) => file.path)).toEqual(["app.json", "icon.svg", "src/App.tsx"]);
  });

  test("compile_error, import_forbidden, import_unresolved, import_dynamic, kit_export_unknown", async () => {
    expect(found(await check({ "src/App.tsx": "export default function App() {\n  return <div>;\n}\n" }), "compile_error")[0]).toMatchObject({ file: "src/App.tsx", line: 2 });
    // An imported .json that is no JSON is the app's error, not a left-out file.
    // TypeScript drops an import nothing uses: each fixture uses what it imports.
    found(await check({ "src/App.tsx": `import rows from "./rows.json";\n${APP}export const used = rows;\n`, "src/rows.json": "{ nope" }), "compile_error");
    expect(found(await check({ "src/App.tsx": `import pad from "left-pad";\n${APP}export const used = pad;\n` }), "import_forbidden")[0]).toMatchObject({ file: "src/App.tsx", line: 1 });
    found(await check({ "src/App.tsx": `import { x } from "./missing";\n${APP}export const used = x;\n` }), "import_unresolved");
    // An SVG travels with the app but is no module.
    expect(found(await check({ "src/App.tsx": `import logo from "../icon.svg";\n${APP}export const used = logo;\n` }), "import_unresolved")[0]?.hint).toContain("cannot be imported");
    found(await check({ "src/App.tsx": `${APP}\nexport const later = () => import("./other");\n` }), "import_dynamic");
    const misspelt = found(await check({ "src/App.tsx": APP.replace("RecordTable }", "RecordTable, Buton }") + "export const b = Buton;\n" }), "kit_export_unknown");
    expect(misspelt[0]?.hint).toContain("Button");
  });

  test("storage_unavailable is an error, network_blocked a warning", async () => {
    const storage = found(await check({ "src/App.tsx": `${APP}\nexport const saved = () => window.localStorage.getItem("x") ?? document.cookie;\n` }), "storage_unavailable");
    expect(storage.map((each) => each.line)).toEqual([7, 7]);
    // In a string or comment it is no access.
    expect(codes(await check({ "src/App.tsx": `${APP}\n// localStorage is not available\nexport const note = "localStorage";\n` }))).toEqual([]);
    const network = await check({
      "src/App.tsx": `import "./app.css";\n${APP.replace("<Page title=\"Matters\">", "<Page title=\"Matters\"><img src=\"https://example.com/logo.png\" />")}\nexport const load = () => fetch("/api");\n`,
      "src/app.css": "@import url(\"https://fonts.example.com/a.css\");\n.x { background: url(data:image/png;base64,AA==); }\n",
    });
    expect(network.ok).toBe(true);
    expect(found(network, "network_blocked").map((each) => `${each.file}:${each.line}`).sort()).toEqual(["src/App.tsx:5", "src/App.tsx:8", "src/app.css:1"]);
  });

  test("secret_undeclared: a secret the code names that app.json does not declare", async () => {
    const declares = manifest({ secrets: [{ name: "PEP_API_KEY", description: "API key of the PEP screening", hosts: ["api.pep-check.example"] }] });
    const code = (header: string) => `import { Page, secret, web } from "@legalwork/app-kit";

export const screen = (name: string) => web.fetch("https://api.pep-check.example/v1/screen", {
  method: "POST", headers: { Authorization: ${header} }, body: JSON.stringify({ name }),
});
export default function App() {
  return <Page title="PEP" />;
}
`;
    // A request's body is text: JSON.stringify there packs nothing the app keeps.
    expect(codes(await check({ "app.json": declares, "src/App.tsx": code('`Bearer ${secret("PEP_API_KEY")}`') }))).toEqual([]);
    const undeclared = await check({ "app.json": declares, "src/App.tsx": code('`Bearer ${secret("REGISTER_TOKEN")}`') });
    expect(undeclared.ok).toBe(false);
    expect(found(undeclared, "secret_undeclared").map((each) => `${each.file}:${each.line}`)).toEqual(["src/App.tsx:4"]);
    // Written as the placeholder itself, it is the same secret.
    expect(codes(await check({ "src/App.tsx": code('"Bearer {{secrets.PEP_API_KEY}}"') }))).toEqual(["secret_undeclared"]);
  });

  test("network_blocked: with internet access an app makes requests, and still loads nothing from a URL", async () => {
    const weather = `${APP}\nexport const today = () => fetch("https://api.open-meteo.com/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m");\n`;
    const internet = manifest({ permissions: { backOffice: { read: ["matters"], write: [] }, internet: true } });
    // Without it the request fails, and the hint names the switch.
    expect(found(await check({ "src/App.tsx": weather }), "network_blocked")[0]?.hint).toContain('"internet": true under permissions');
    expect(codes(await check({ "app.json": internet, "src/App.tsx": weather }))).toEqual([]);
    const image = found(await check({ "app.json": internet, "src/App.tsx": APP.replace("<Page title=\"Matters\">", "<Page title=\"Matters\"><img src=\"https://example.com/logo.png\" />") }), "network_blocked");
    expect(image.map((each) => [each.line, each.hint?.includes("URL.createObjectURL")])).toEqual([[4, true]]);
  });

  test("values_packed warns of JSON kept as text, where each value belongs in a field", async () => {
    const packed = await check({ "src/App.tsx": `${APP}\nexport const pack = (inputs: object) => JSON.stringify(inputs);\nexport const unpack = (text: string) => JSON . parse(text);\n` });
    expect(packed.ok).toBe(true);
    expect(found(packed, "values_packed").map((each) => [each.line, each.hint?.includes("one field per value")])).toEqual([[7, true], [8, true]]);
    // Named in a string or a comment, or a method of something else, it is no packing.
    expect(codes(await check({ "src/App.tsx": `${APP}\n// JSON.stringify(x)\nexport const note = "JSON.parse(text)";\nexport const other = (my: { JSON: { parse(text: string): string } }) => my.JSON.parse("x");\n` }))).toEqual([]);
  });

  test("scope_undeclared: reading an object it does not list, writing one it may only read", async () => {
    const read = found(await check({ "src/App.tsx": `import { useRecords } from "@legalwork/app-kit";\n${APP}\nexport function Clients() { return useRecords("clients").records.length; }\n` }), "scope_undeclared");
    expect(read[0]).toMatchObject({ file: "src/App.tsx", line: 8, hint: expect.stringContaining("permissions.backOffice.read") });
    const written = found(await check({ "src/App.tsx": `import { db } from "@legalwork/app-kit";\n${APP}\nexport const add = () => db.table("matters").create({ name: "New" });\n` }), "scope_undeclared");
    expect(written[0]?.hint).toContain("permissions.backOffice.write");
    const form = found(await check({ "src/App.tsx": APP.replace("RecordTable object=\"matters\" columns={[\"name\", \"status\"]}", "RecordForm object=\"matters\"").replace("RecordTable }", "RecordForm }") }), "scope_undeclared");
    expect(form[0]?.message).toContain("saves records of");
  });

  test("scope_undeclared: tasks and the calendar used without asking for them, or changed with read only", async () => {
    const using = (imports: string, body: string, permissions: Record<string, unknown> = {}) => check({
      "app.json": manifest({ permissions: { backOffice: { read: ["matters"], write: [] }, ...permissions } }),
      "src/App.tsx": `import { ${imports} } from "@legalwork/app-kit";\n${APP}\n${body}\n`,
    });
    const issues = (result: AppValidation) => result.issues.filter((each) => each.code === "scope_undeclared").map((each) => [each.line, each.message, each.hint]);

    // Reading: the adapter's calls, the hook, and opening a task.
    for (const [imports, body] of [["tasks", "export const all = () => tasks.list();"], ["tasks", "export const one = (id: string) => tasks.get(id);"],
      ["useTasks", "export function Open() { return useTasks({ status: \"open\" }).tasks.length; }"], ["ui", "export const open = (id: string) => ui.openTask(id);"]] as const) {
      const [issue] = found(await using(imports, body), "scope_undeclared");
      expect([issue?.file, issue?.line, issue?.message, issue?.hint]).toEqual(["src/App.tsx", 8, "src/App.tsx reads tasks, but app.json does not ask for them.", expect.stringContaining('"tasks": "read"')]);
      expect(codes(await using(imports, body, { tasks: "read" }))).toEqual([]);
    }
    for (const [imports, body] of [["calendar", "export const due = () => calendar.list({ from: \"2026-01-01\", to: \"2026-02-01\" });"],
      ["useCalendar", "export function Due() { return useCalendar({ from: \"2026-01-01\", to: \"2026-02-01\" }).entries.length; }"]] as const) {
      const [issue] = found(await using(imports, body), "scope_undeclared");
      expect([issue?.line, issue?.message, issue?.hint]).toEqual([8, "src/App.tsx reads the calendar, but app.json does not ask for it.", expect.stringContaining('"calendar": "read"')]);
      expect(codes(await using(imports, body, { calendar: "read" }))).toEqual([]);
    }

    // Writing needs "write"; "read" is not enough.
    for (const [area, body, message] of [
      ["tasks", "export const add = () => tasks.create({ title: \"Call the court\" });", "src/App.tsx changes tasks, but app.json does not allow the app to change them."],
      ["tasks", "export const done = (id: string) => tasks.update(id, { status: \"done\" });", "src/App.tsx changes tasks, but app.json does not allow the app to change them."],
      ["calendar", "export const add = () => calendar.add({ title: \"Hearing\", start: \"2026-05-04\" });", "src/App.tsx changes the calendar, but app.json does not allow the app to change it."],
      ["calendar", "export const add = (input: DeadlineInput) => calendar.addDeadline({ title: \"Appeal\", input });", "src/App.tsx changes the calendar, but app.json does not allow the app to change it."],
      ["calendar", "export const move = (entry: CalendarEntry) => calendar.update(entry, { status: \"completed\" });", "src/App.tsx changes the calendar, but app.json does not allow the app to change it."],
      ["calendar", "export const confirm = (entry: CalendarEntry) => calendar.confirm(entry);", "src/App.tsx changes the calendar, but app.json does not allow the app to change it."],
      ["calendar", "export const remove = (entry: CalendarEntry) => calendar.remove(entry);", "src/App.tsx changes the calendar, but app.json does not allow the app to change it."],
    ] as const) {
      const imports = body.includes("DeadlineInput") ? `${area}, type DeadlineInput` : body.includes("CalendarEntry") ? `${area}, type CalendarEntry` : area;
      for (const permissions of [{}, { [area]: "read" }]) {
        const [issue] = found(await using(imports, body, permissions), "scope_undeclared");
        expect([issue?.message, issue?.hint]).toEqual([message, expect.stringContaining(`"${area}": "write"`)]);
      }
      expect(codes(await using(imports, body, { [area]: "write" }))).toEqual([]);
    }

    // The member's projects: an app that reads tasks or the calendar may list them, another may not.
    for (const [imports, body] of [["projects", "export const all = () => projects.list();"],
      ["useProjects", "export function Choice() { return useProjects().projects.length; }"]] as const) {
      const [issue] = found(await using(imports, body), "scope_undeclared");
      expect([issue?.line, issue?.message, issue?.hint]).toEqual([8, "src/App.tsx lists the member's projects, but app.json asks for neither the calendar nor tasks.", expect.stringContaining('"calendar" (or "tasks")')]);
      for (const permissions of [{ calendar: "read" }, { calendar: "write" }, { tasks: "read" }, { tasks: "write" }]) expect(codes(await using(imports, body, permissions))).toEqual([]);
    }

    // The project's details: only read, with permissions.project.
    for (const [imports, body] of [["projects", "export const here = () => projects.current();"],
      ["useProject", "export function Court() { return useProject().project?.fields.length; }"]] as const) {
      const [issue] = found(await using(imports, body), "scope_undeclared");
      expect([issue?.line, issue?.message, issue?.hint]).toEqual([8, "src/App.tsx reads the project's details, but app.json does not ask for it.", 'Set "project": "read" under permissions in app.json.']);
      expect(codes(await using(imports, body, { project: "read" }))).toEqual([]);
    }
    expect(found(await check({ "app.json": manifest({ permissions: { project: "write" } }) }), "manifest_invalid")).toHaveLength(1);

    // The calculator needs no permission, and neither does a name of the app's own that only looks like the kit's.
    expect(codes(await using("deadlines", "export const run = (input: Parameters<typeof deadlines.calculate>[0]) => deadlines.calculate(input);"))).toEqual([]);
    expect(codes(await using("cn", "const tasks = { list: () => [1, 2] };\nconst calendar = { add: (title: string) => title };\nexport const own = () => [tasks.list(), calendar.add(\"x\"), cn(\"a\")];"))).toEqual([]);
    // Text that mentions a call is no use of it.
    expect(codes(await using("cn", "export const help = \"Call tasks.create() to add one\"; // calendar.add(entry)\nexport const classes = cn(\"a\");"))).toEqual([]);

    // The project's matter is a read of that object.
    const client = found(await using("useProjectRecords", "export function Client() { return useProjectRecords(\"clients\").records.length; }"), "scope_undeclared");
    expect(client[0]).toMatchObject({ line: 8, hint: expect.stringContaining("permissions.backOffice.read") });
    expect(codes(await using("useProjectRecords", "export function Matter() { return useProjectRecords(\"matters\").records.length; }"))).toEqual([]);
  });

  test("object_unknown, field_unknown, relation_unreadable against the firm's model", async () => {
    found(await check({ "app.json": manifest({ permissions: { backOffice: { read: ["matters", "widgets"], write: [] } } }) }), "object_unknown");
    expect(found(await check({ "src/App.tsx": APP.replace("\"status\"", "\"stage\"") }), "field_unknown")[0]?.hint).toContain("\"status\"");
    // A table of parties shows each one's matter: the app must read matters too.
    const parties = await check({
      "app.json": manifest({ permissions: { backOffice: { read: ["parties"], write: [] } } }),
      "src/App.tsx": APP.replaceAll("\"matters\"", "\"parties\"").replace("\"status\"", "\"matter\""),
    });
    expect(parties.ok).toBe(true);
    expect(found(parties, "relation_unreadable")[0]?.message).toContain("\"parties.matter\"");
  });

  test("the data an app declares: data_setup_needed, and each conflict with the firm's model", async () => {
    const object = (fields: unknown[], id = "deadlines") => ({ id, label: "Deadline", plural: "Deadlines", fields });
    const declared = (...objects: unknown[]) => ({ "app.json": manifest({ data: { objects } }) });
    const setup = await check(declared(object([{ id: "dueOn", label: "Due on", type: "date" }]), object([{ id: "deadline", label: "Deadline", type: "date" }], "matters")));
    expect(setup.ok).toBe(true);
    expect(found(setup, "data_setup_needed")[0]?.message).toBe("The firm's Back Office does not have the object \"deadlines\" and the field \"matters.deadline\" yet.");
    found(await check(declared(object([{ id: "matter", label: "Matter", type: "relation", target: "ghosts" }]))), "data_relation_target");
    found(await check(declared(object([{ id: "name", label: "Name", type: "number" }]))), "data_name_field");
    found(await check(declared(object([{ id: "status", label: "Status", type: "number" }], "matters"))), "data_field_mismatch");
    found(await check(declared(object([{ id: "dueOn", label: "Due on", type: "date" }, { id: "dueOn", label: "Due", type: "date" }]))), "data_model");
    const model = defaultBackOfficeModel();
    const archived = { ...model, objects: model.objects.map((each) => (each.id === "parties" ? { ...each, archived: true } : each)) };
    found(await check(declared(object([{ id: "role", label: "Role", type: "text" }], "parties")), archived), "data_object_archived");
  });

  test("model_unavailable: without the firm's model only the app itself is checked", async () => {
    const result = await check({}, null);
    expect(result.ok).toBe(true);
    found(result, "model_unavailable");
  });

  test("every issue code of the registry's table comes from a fixture here or in the registry and Firm Hub tests", () => {
    const elsewhere = ["id_taken", "app_exists", "app_changed", "package_invalid", "secret_in_files"];
    expect(Object.keys(APP_ISSUE_CODES).filter((code) => !covered.has(code) && !elsewhere.includes(code))).toEqual([]);
  });
});

/** The skill's examples, exactly as SKILL.md shows them: every "#### `Apps/…`" heading and the fence under it. */
async function skillExamples(): Promise<Record<string, string>> {
  const skill = await readFile(new URL("../../resources/core-opencode/skills/legalwork-apps/SKILL.md", import.meta.url), "utf8");
  return Object.fromEntries([...skill.matchAll(/^#### `(Apps\/[^`]+)`\n\n```\w+\n([\s\S]*?)^```$/gm)].map((match) => [match[1] ?? "", match[2] ?? ""]));
}

describe("the legalwork-app-icon skill's templates", () => {
  test("are complete app icons the registry takes as they are", async () => {
    const skill = await readFile(new URL("../../resources/core-opencode/skills/legalwork-app-icon/SKILL.md", import.meta.url), "utf8");
    const icons = [...skill.matchAll(/^#### (.+)\n\n```svg\n([\s\S]*?)^```$/gm)].map((match) => ({ name: match[1] ?? "", svg: match[2] ?? "" }));
    expect(icons.map((icon) => icon.name)).toEqual([
      "Shield with check, green", "Calendar, white with a red header", "Documents, blue: depth from two layers of glass", "Percent sign, orange: a symbol drawn with strokes",
    ]);
    for (const icon of icons) {
      const result = await check({ "icon.svg": icon.svg });
      expect([icon.name, result.ok, result.iconStyle, codes(result)]).toEqual([icon.name, true, "full", []]);
    }
    // The plain glyph it shows for when the user asks for one.
    const glyph = /^```svg\n(<svg [^\n]*currentColor[^\n]*)\n```$/m.exec(skill)?.[1] ?? "";
    const plain = await check({ "icon.svg": glyph });
    expect([plain.ok, plain.iconStyle, codes(plain)]).toEqual([true, "glyph", []]);
  });
});

describe("the legalwork-apps skill's examples", () => {
  test("register cleanly against the default Back Office model", async () => {
    const examples = await skillExamples();
    expect(Object.keys(examples).sort()).toEqual([
      "Apps/conflict-checks/app.json", "Apps/conflict-checks/icon.svg", "Apps/conflict-checks/src/App.tsx",
      "Apps/deadline-tracker/app.json", "Apps/deadline-tracker/icon.svg", "Apps/deadline-tracker/src/App.tsx",
      "Apps/matter-intake/app.json", "Apps/matter-intake/icon.svg", "Apps/matter-intake/src/App.tsx",
    ]);
    const project = await folder(examples);
    // Calculates with LegalWork and keeps its deadlines in the calendar: nothing to set up in Back Office.
    const tracker = await validateAppFolder(join(project, "Apps/deadline-tracker"), { model: defaultBackOfficeModel() });
    expect(tracker.issues).toEqual([]);
    expect(tracker.ok).toBe(true);
    // With a category, and an app icon rather than a line drawing.
    expect([tracker.manifest?.category, tracker.iconStyle]).toEqual(["deadlines", "full"]);
    expect(tracker.manifest?.permissions).toEqual({ backOffice: { read: ["matters"], write: [] }, tasks: "write", calendar: "write", project: "none", internet: false });
    const register = await validateAppFolder(join(project, "Apps/conflict-checks"), { model: defaultBackOfficeModel() });
    expect(register.issues.map((each) => each.code)).toEqual(["data_setup_needed"]);
    expect(register.ok).toBe(true);
    expect([register.manifest?.category, register.iconStyle]).toEqual(["compliance", "full"]);
    const intake = await validateAppFolder(join(project, "Apps/matter-intake"), { model: defaultBackOfficeModel() });
    expect(intake.issues).toEqual([]);
    expect(intake.ok).toBe(true);
    expect([intake.manifest?.category, intake.iconStyle]).toEqual(["intake", "full"]);
  });
});
