import { appIssue, type AppIssue } from "./schema.js";

/**
 * Every issue the registry can return: its severity and what it means. The
 * legalwork-apps skill's reference is rendered from this table
 * (scripts/gen-apps-skill.ts), and `issue()` takes only its codes, so what the
 * agent is told and what the registry answers cannot drift apart.
 */
export const APP_ISSUE_CODES = {
  folder_missing: { severity: "error", meaning: "The path is not a folder." },
  manifest_missing: { severity: "error", meaning: "The folder has no app.json at its top." },
  manifest_invalid: { severity: "error", meaning: "app.json is not valid JSON or breaks the manifest schema. One issue per problem, with its place in the file." },
  entry_missing: { severity: "error", meaning: "The module app.json names as `entry` is not in the folder, or is no code file." },
  entry_default_export: { severity: "error", meaning: "The entry module has no default export. It must export the app's root React component as default." },
  icon_missing: { severity: "error", meaning: "The file app.json names as `icon` is not in the folder." },
  icon_invalid: { severity: "error", meaning: "The icon is not a self-contained SVG: it must be well-formed, have a root <svg> with a viewBox, stay under the size limit, and contain no script, foreignObject, event handler, DOCTYPE or reference outside the file. A picture may be embedded as data:image/png, jpeg or webp;base64." },
  path_invalid: { severity: "error", meaning: "A file's path has characters apps may not use, or is too long." },
  package_too_large: { severity: "error", meaning: "The folder has more files or bytes than an app may have." },
  compile_error: { severity: "error", meaning: "A file does not compile: a syntax error, a top-level await, import.meta, or an imported .json file that is no JSON." },
  import_forbidden: { severity: "error", meaning: "A module imports something other than react, @legalwork/app-kit or a file of the app. The runtime has no npm packages." },
  import_unresolved: { severity: "error", meaning: "A relative import names no code, .json or .css file of the app." },
  import_dynamic: { severity: "error", meaning: "import() or a computed require(): imports must be static." },
  kit_export_unknown: { severity: "error", meaning: "A name taken from @legalwork/app-kit that the kit does not export." },
  storage_unavailable: { severity: "error", meaning: "The code uses localStorage, sessionStorage, indexedDB or document.cookie. The app's frame has none of them and the access throws." },
  scope_undeclared: { severity: "error", meaning: "The code reads or writes a Back Office object that app.json does not list under permissions.backOffice, or uses tasks or the calendar without permissions.tasks or permissions.calendar." },
  object_unknown: { severity: "error", meaning: "permissions.backOffice lists an object the firm's Back Office does not have (or has archived) and data.objects does not declare." },
  field_unknown: { severity: "error", meaning: "The code names a field the object does not have, neither in the firm's Back Office nor in data.objects." },
  data_relation_target: { severity: "error", meaning: "A relation field declared in data.objects points at an object that neither exists nor is declared." },
  data_name_field: { severity: "error", meaning: "A declared object's `name` field is not a text field." },
  data_object_archived: { severity: "error", meaning: "data.objects declares an object the firm archived." },
  data_field_mismatch: { severity: "error", meaning: "data.objects declares a field the firm already has with another type or relationship." },
  data_model: { severity: "error", meaning: "The firm's Back Office model does not take the declared objects for another reason; the message says which." },
  id_taken: { severity: "error", meaning: "Another app already uses this ID: an app of the firm, or another working copy's preview that waits to be saved or discarded." },
  app_exists: { severity: "error", meaning: "A saved app has this ID, and the folder is not a working copy of it. Change a saved app in a copy made with legalwork_app_copy; give a new app another ID." },
  app_changed: { severity: "error", meaning: "The app was saved again after this working copy was made. Make a fresh copy with legalwork_app_copy and apply the changes there, so they do not undo the other ones." },
  secret_undeclared: { severity: "error", meaning: "The code names a secret (secret(\"NAME\") or {{secrets.NAME}}) that app.json does not declare under `secrets`." },
  secret_in_files: { severity: "error", meaning: "A file of the app holds the value of one of its secrets. Values never belong in an app's files: write secret(\"NAME\") where the request needs it." },
  package_invalid: { severity: "error", meaning: "An app from the Firm Hub is not a package of files with the app's ID." },
  file_ignored: { severity: "warning", meaning: "A file or folder was left out of the app: an unsupported file type, a link, node_modules, dist, or a .json file that is no JSON and that nothing imports." },
  icon_not_square: { severity: "warning", meaning: "The icon's viewBox is not square, so it will look off-centre." },
  icon_text: { severity: "warning", meaning: "The icon uses <text>, which is drawn in whatever font the computer has and cannot be read when the icon is small." },
  relation_unreadable: { severity: "warning", meaning: "A record component shows a relation field whose target object the app may not read: the related records' names and the picker fail. Add the target to permissions.backOffice.read." },
  values_packed: { severity: "warning", meaning: "The code packs values into text with JSON.stringify (or unpacks a field with JSON.parse). What an app keeps belongs in Back Office fields, one per value: packed text cannot be searched, filtered, shown or edited in Back Office." },
  network_blocked: { severity: "warning", meaning: "The code looks like it loads something the app's frame blocks: a request (fetch, XMLHttpRequest, WebSocket, EventSource) from an app whose app.json does not set permissions.internet, or a URL as src, a CSS url() or @import, which no app loads. That call fails. A request that needs a key goes through web.fetch." },
  model_unavailable: { severity: "warning", meaning: "Back Office could not be read, so objects and fields were not checked against the firm's model." },
  data_setup_needed: { severity: "warning", meaning: "The firm's Back Office lacks objects or fields the app declares. LegalWork offers to add them when the app is opened." },
} as const satisfies Record<string, { severity: AppIssue["severity"]; meaning: string }>;

export type AppIssueCode = keyof typeof APP_ISSUE_CODES;

export function issue(code: AppIssueCode, message: string, extra: Pick<AppIssue, "file" | "line" | "hint"> = {}): AppIssue {
  return appIssue(APP_ISSUE_CODES[code].severity, code, message, extra);
}
