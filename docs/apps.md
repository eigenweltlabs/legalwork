# LegalWork Apps

Small web apps a member's agent writes into a folder, which LegalWork checks, mounts in a sandboxed frame and lets work with Back Office records, the member's tasks, their calendar and the deadline calculator. The user guide is [user-guide/apps.md](user-guide/apps.md); this note is for people changing the subsystem.

## The pieces

| Piece | Where | What it does |
|---|---|---|
| Contract | `packages/types/src/apps.ts` | The manifest (`app.json`) with its permissions per area (`appMay`), issues, summaries, the bridge protocol and the shapes it carries (records, tasks, calendar entries, deadline calculations), the Firm Hub package, `appModelAdditions`, `resolveAppImport`. |
| App kit | `packages/app-kit` | What an app imports (`@legalwork/app-kit`): the Back Office adapter `db`, `tasks`, `calendar`, `deadlines`, hooks, components. Also the runtime that runs inside the frame and the frame's fixed document. `src/catalog.ts` lists every export as data. |
| Registry | `apps/server/src/apps` | Keeps every saved app in one place for all projects, checks working copies against the contract, compiles them, writes working copies of saved apps, serves bundles, takes mount reports, publishes to and follows the Firm App Store (Firm Hub items of kind `app`). `preview-watch.ts` rebuilds a preview when its working copy changes and keeps its log. `access.ts` is what an app may do as its manifest says (`AppGrant`), and `data-routes.ts` serves an app's tasks, calendar, deadline and project calls. |
| Agent tools and skill | `apps/server/src/opencode-plugins/legalwork-app-tools.ts`, `apps/server/resources/core-opencode/skills/legalwork-apps` | `legalwork_app_copy`, `legalwork_app_register`, `legalwork_app_list`, `legalwork_app_issues`, `legalwork_app_secret_request`; the skill that tells the agent how to write and change an app. |
| Host | `apps/app/src/react-app/domains/apps` | The frame (`AppFrame`), the bridge handlers, the check runner, the Apps page, the app page, the project tab and the chat's card for an app being built (`app-build-card.tsx`). |
| Rail and onboarding | `apps/app/src/react-app/shell/shell-config.tsx`, `domains/session/sidebar`, `domains/onboarding`, `domains/apps/builtin-apps.ts` | Built-in entries and apps share one rail (`navOrder` holds built-in keys and `app:<id>` keys). Home, Assistant, Files, Workflows and Back Office start pinned. Right-click any app to unpin it. More apps lists unpinned entries, installed page apps in Your apps and the App Store. The rail supports direct reordering. Setup covers welcome, sign-in, mail and calendars, storage and optional desktop Office add-ins. Setup runs in the Assistant workspace. Projects, Recorder and Wiki handle their own first use. Eigenwelt cloud dictation initializes when the account connects and keeps a working selection. |
| Firm Hub kind | `data-service/core/src/hub` | The kind `app`: an app's source files as a hub item. |

## The registry is the only gate

A member's agent may write any files anywhere. LegalWork has an opinion only when a folder of a project is registered (`POST /apps/register` with the project's `workspaceId` and a path inside it, which the agent's `legalwork_app_register` calls). No other folder becomes an app: the library has no way to add one from a folder, and the route refuses a full path.

1. **Check.** The manifest parses; every file has an allowed type and a safe path; the code compiles (sucrase: TypeScript and JSX to CommonJS modules); imports name only `react`, `@legalwork/app-kit` (and only names in the kit catalog) or the app's own files; the entry has a default export; the icon is a plain SVG; every Back Office object the code names is in `permissions`; code that uses the kit's `tasks`, `calendar`, `useTasks`, `useCalendar` or `ui.openTask` has `permissions.tasks` or `permissions.calendar` to match (`scope_undeclared`); every object in `permissions` exists in the model or is declared in `data.objects`; what the app declares can be added to the model.
2. **Answer.** Problems go back as `AppIssue`s: a stable code, a message, the file and line, and a hint that says how to fix it. A failed registration changes nothing.
3. **Snapshot.** What passed is stored with its SHA-256 digest. LegalWork mounts that snapshot, never the folder, so what runs is what was checked. Changing the folder changes nothing until it is registered again. The saved snapshots are the apps: they live in the registry (`<runtime>/apps`), one place for all projects, and no summary names a folder.

   A registration is always kept as a **preview**: the same checked snapshot, shown to the member in a project tab (`AppProjectTab`, opened by `useAppPreviewTabs`), but not the app. `POST /apps/:id/save` makes it the app, or its new version; `DELETE /apps/:id/draft` drops it. Both need the owner scope, which the app window has and an agent has not: saving is the member's decision, and registering never saves. Until then the library, the rail and the Firm App Store keep the version saved before. Only a firm app is registered as saved outright (`apps/firm.ts`).

   **Working copies.** A folder is changed and registered as a working copy. The registry remembers which folders are copies of which saved version (`copies` in `index.json`: folder, app ID, base digest). `POST /apps/:id/copy` (the agent's `legalwork_app_copy`) writes the saved version's files into a folder of a project, `Apps/<id>` by default, and records it with the saved digest as its base; a folder that holds other files is replaced only with `replace`, and never the project folder itself. A registration under an ID that a saved app of the member's has is taken only from a copy whose base is the version saved now, or with exactly the saved files: another folder is refused with `app_exists`, a copy made before the app was saved again with `app_changed`. A preview keeps its folder and base, and `POST /apps/:id/save` refuses with 409 `app_changed` when the app was saved since; saving makes the preview's folder a copy of the new version. One preview per app: another copy's waiting preview refuses a second one (`id_taken`) until the member saves or drops it. Saving is a push to that one place, so no change silently undoes another. Indexes written before kept a `sourcePath` per app: loading strips it and records that folder as a copy of the saved version.
4. **Mount report.** A window test-mounts every new snapshot hidden and without writing (`mode: "check"`), and every real mount reports too. `health` goes from `unchecked` to `ok` or `failing`, and what the app reported (render errors, rejected promises, blocked network calls, refused bridge calls) is kept as issues. The agent's register tool waits for that first report, so runtime failures reach the agent the same way static ones do.

The skill's reference (`skills/legalwork-apps/references/contract.md`) is generated from the manifest schema, the registry's issue codes, the kit catalog and the deadline calculator's rules (`apps/server/scripts/gen-apps-skill.ts`); a test fails when it is stale. The agent is told the same rules the registry enforces.

## Previews follow their working copy

While an agent builds or changes an app, the member watches it change (`preview-watch.ts`):

- **What is watched.** The working copy of every preview an agent registered in a project (`POST /apps/register` goes through `PreviewWatch.register`), and every copy `legalwork_app_copy` made, whose first change becomes a preview in the chat that made it. Discarding the preview or removing the app ends the watch; saving does not, so the agent can go on. After a restart the previews' copies are watched again (`previewSources`), without a build.
- **When it builds.** On the file system's events (`fs.watch`, recursive), never by polling, 1.5 s after the last change (`PREVIEW_QUIET_MS`), so an agent writing several files builds once. One build per copy at a time with at most one waiting, and the registry checks one copy at a time. A build whose files have the fingerprint the last one checked (`folderFingerprint`: the files a check reads, nothing compiled) does nothing; hidden files, `node_modules` and `dist` are no change (`appFileMatters`). A check that fails keeps the preview as it was. Registering a preview with the digest it already has changes nothing and starts no frame. A watch does not hear what changes in the moment it starts, so 1.5 s after its start the copy is compared once with what the latest build checked (`WATCH_START_MS`), which builds only when the files differ.
- **What the window shows.** `GET /apps` carries `builds`: per watched copy the state of its latest build (`building`, `built`, `failed`), its issues and the files that changed. A project tab starts the new version behind the one shown and swaps it in once it has something to show (`SwappingApp` in `app-frame.tsx`): no blank frame between versions, at most two frames. A version a tab starts is not mounted again hidden to test it (`addAppInTab`, `AppCheckRunner`). The preview bar names a build under way or a change that does not build yet. A preview opens beside the chat when it is new; a rebuild does not bring it to the front.
- **The card.** `legalwork_app_register` and `legalwork_app_copy` show as one card per working copy in a run of activity (`AppBuildCard`, grouped in `getAssistantRenderGroups`): the app, where it stands (checking, building, starting, running, not building yet) and **Open**, which opens it beside the chat. It names no file and no folder. A card whose preview the member discarded says so and offers **Show again**: it registers the working copy once more as a preview of the same chat (`showAgain` in `app-queries.ts`) and opens it beside the chat; where the files are gone or do not build, it says that instead. The tools are in the schema registry of `packages/types/src/chat-tool-results.ts`, so their calls from Code Mode show the card too.
- **The log.** Every build, every start of the preview (`/apps/:id/report`) and what it writes to its console go to `.legalwork/preview.log` in the working copy (`APP_PREVIEW_LOG`). The kit sends console lines as `log` notices in batches (`packages/app-kit/src/console.ts`); the host forwards a preview's lines once a second to `POST /apps/:id/log`, and lines of a version that is not the preview's are dropped. Each build starts the file afresh; discarding drops it. Nothing of it is pushed to the agent: the tools' results, the skill and the `apps` reminder name the file, and the agent reads it when it wants to. A copy compares its files with the saved ones without hidden files, so the log is never "other work".
- **The member only says what they want.** "Build me an app for …", "change the deadline app", "can you make a button for …", "make this blue": copying, checking and registering are the agent's, never asked for and never mentioned. The agent finds the app itself: `GET /apps` gives every preview its working copy relative to its project (`path`, from the watch), and both `legalwork_app_list` and the `apps` reminder say per app how to change it (`whereToChange` in `legalwork-app-tools.ts`): a preview of this project in its folder, a saved app after `legalwork_app_copy`. A wish about how an app looks or works means the app open beside the chat. To the member the agent says what the app does now, never folders, files, registering or logs (`PLAIN`, in the tool notes, the project guidance and the skill).
- **A discarded preview is not lost.** Discarding drops the preview from the registry and stops its watch; the files stay in the project. The preview's tab closes with it (`AppProjectTab` closes a tab whose preview is gone and that was never saved). `GET /apps/folders?workspaceId=…` lists the app folders under `Apps/` of a project (`APPS_FOLDER`), and `legalwork_app_list` names those that are no preview as `notShown`, each with how to show it again, so "where is my app?" or "bring the deadline app back" is one `legalwork_app_register` by the agent.

## The frame

The host renders `<iframe sandbox="allow-scripts allow-forms" srcDoc={appFrameDocument(app.permissions.internet)}>`:

- **No same-origin.** The frame has an opaque origin: no access to the app window, its storage, the desktop bridge or the local server's tokens. The app window itself has no CSP and holds the desktop bridge, and the local server answers any origin that presents its token, so app code must never run there or learn a token.
- **Network only with `permissions.internet`.** The document's CSP has `connect-src 'none'` and loads nothing from a URL. An app whose manifest sets `permissions.internet` gets the same document with `connect-src https: wss:` (`APP_FRAME_INTERNET_DOCUMENT`): `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource` reach services that answer `Origin: null` with CORS; scripts, styles, fonts, images and media still never load from a URL. The agent sets the flag itself when a request needs another service's data; the store page shows it among the facts at the top and under **Access**, for the member and the firm alike. The validator flags requests only in apps without it, with a hint that names the flag, and the runtime's policy reports say which case it was. Electron additionally refuses navigations of preview frames (`apps/desktop/electron/app-url.mjs`).
- **Constant documents.** One per network policy, and nothing app-specific is written into the HTML. The frame's bootstrap asks for a `boot` message and gets the styles, the Tailwind theme, the scripts (Tailwind's in-browser compiler, the kit runtime) and the app's compiled modules, which it runs as blob scripts of its own. No app or library text is ever parsed as markup.
- **`allow-forms`** only so that submit events fire; `form-action 'none'` blocks every real submission.
- **No navigation.** The frame's document is `about:srcdoc`, so the browser would resolve a link against the app window's address and navigate the frame there. The runtime takes link clicks instead (a `#place` scrolls, a `legalwork://app/back-office/…` link opens the record), and the desktop refuses every other navigation of the frame (`allowsPreviewNavigation`, which also holds when the frame is already gone).

Styling: the frame gets the design tokens (`packages/ui/src/styles/tokens.css`), Inter as a data URL, and `packages/app-kit/src/theme.css`, which maps the same semantic utilities the main app has (`bg-background`, `text-muted-foreground`, …). `@tailwindcss/browser` compiles the classes kit components and the app use, inside the frame.

## The bridge

The frame's only way out is `postMessage` to its parent (`AppBridgeRequest` → `AppBridgeResponse`; notices `boot`, `ready`, `issue`, `title`; events `db.changed`, `context.changed`). The methods are one list (`BRIDGE_METHODS` in the contract) with a parameter and a result schema each. The host:

- accepts messages only from the frame it rendered, and validates every message and every call's parameters with the contract's schemas;
- checks the app's `permissions` before anything else (`scope` error) and refuses writes in a check mount (`dry_run`);
- forwards to the local server with the member's own access, naming the app, and the server checks the manifest again (next section).

| Call | Needs | Server route |
|---|---|---|
| `db.schema`, `db.list`, `db.get`, `db.save` | the object under `permissions.backOffice` | `GET /back-office?schema=1&app=<id>`, `POST /back-office/query` (`db.list`: page by page; for an app only `objectId`, `archived`, `limit`, `cursor`, and links only to types it may read), `GET /back-office/record-page`, `POST /back-office/records` |
| `project.records` | the objects under `permissions.backOffice` | `GET /apps/:id/data/project-records` |
| `project.details` | `permissions.project: "read"` | `GET /apps/:id/data/project` |
| `tasks.list`, `tasks.get`, `ui.openTask` | `permissions.tasks` | `GET /apps/:id/data/tasks`, `/tasks/:taskId` |
| `tasks.save` | `permissions.tasks: "write"` | `POST /apps/:id/data/tasks` |
| `deadlines.rules`, `deadlines.calculate` | nothing | `GET /apps/:id/data/deadline-rules`, `POST /apps/:id/data/deadline` |
| `calendar.list` | `permissions.calendar` | `GET /apps/:id/data/calendar` |
| `calendar.add`, `calendar.addDeadline` | `permissions.calendar: "write"` | `POST /apps/:id/data/calendar` |
| `calendar.update` | `permissions.calendar: "write"` | `PATCH /apps/:id/data/calendar/:itemId` |
| `calendar.confirm`, `calendar.remove` | `permissions.calendar: "write"` | `POST /apps/:id/data/calendar/:itemId/confirm`, `/remove` |
| `projects.list` | `permissions.calendar` or `permissions.tasks` | `GET /apps/:id/data/projects` |
| `web.fetch` | a secret declared under `secrets`, at an address the member approved | `POST /apps/:id/data/web` |
| `ui.toast`, `ui.confirm`, `ui.openRecord`, `ui.setTitle`, `ui.askAssistant` | nothing (`openRecord`: the object) | none: the window answers |

`ui.askAssistant` puts the text into the message box of the project's chat beside the app's tab and brings that chat forward (`app-ask-assistant.ts`: the chat on screen, else the one opened last, never a subagent's; what the member already typed stays in front). The member sends it; an app never sends a message. On a page of its own, or with no chat open in the project, it answers `unavailable`; a check mount does nothing.

### The server checks the manifest too

The window's check alone would leave the server trusting whoever holds the member's token. So every call an app makes names the app, and the server builds an `AppGrant` (`apps/server/src/apps/access.ts`) from the registered versions of that app, saved and preview: a call is good when one of them asks for it. Refusals are `403 app_scope`, which the bridge turns into `scope`; an app the registry does not know is `400 app_unknown`.

- **Back Office** routes take `?app=<id>`. With it only four routes answer (`APP_ROUTES` in `back-office/routes.ts`: the model, records by id, the record query for one object page by page, saving a record), each checks the object against the grant, and a write may not move a record out of an object the app cannot write. The write is journaled as coming through that app (`actor.agentId = "app:<id>"`), which also puts apps under the rules for agent writes: no removing saved time entries, no private workday bookings. The model read is not filtered on the server (a model needs at least one object); the window hands the app only the objects it may read.
- **Everything else** is under `/apps/:id/data/…` (`apps/server/src/apps/data-routes.ts`). Each route states what it needs, checks the grant first, and answers in the shape the bridge carries, so nothing of how LegalWork stores or syncs a task or an entry reaches an app.

### Tasks, the calendar and deadlines

- **Tasks** are the member's tasks (`TaskStore`), every project's and the inbox. `tasks.save` creates with an ID the frame chose (`create: true`, so a retry writes nothing twice) or changes the keys given, and announces the change to sync like the Tasks page does.
- **The deadline calculator** is the one the Calendar and the assistant use (`calculateWithSkill`, the tested rules of `calendar/deadline-rules.ts`). `deadlines.calculate` stores nothing and needs no permission; it uses the project's installed calculation skills in a project tab and the global ones on a page. What the calculator refuses (422: `missing_inputs`, `unsupported_rule`, `unsupported_scenario`, `outside_coverage`) reaches the app as `invalid` with the calculator's message and `details.reason`.
- **A calculated deadline** is entered with `calendar.addDeadline({ title, input })`: the server calculates again from that input, records the calculation in the project and creates the entry with it. An app never hands over a day together with a claim that it was calculated, so an entry cannot hold another day than the rules give. `calendar.add` enters a date as a manual entry whose source names the app. Both start unverified, like every entry the member did not confirm.
- **Where an entry goes.** The calendar store keeps every entry with a project. An app's entry goes to the project of its tab; `projectId` names another one, and `projectId: null` or a page of its own means no project. An entry of no project is kept where the assistant's calendar tools keep theirs: in the main Assistant's own project (`MainAssistant.workspace()`, created when first needed), which the Calendar shows with every other. The entry carries `general: true` for it. The bridge decides the project (`workspaceId` in the request body, `null` for none; the key must be there), never the server by default. `calendar.list` reads the calendar of the tab's project, of the project `projectId` names, or everything (`scope: "all"`, the default on a page; `scope: "project"` on a page answers `unavailable`). Due tasks are in it only when the app may read tasks.
- **Changing an entry.** `calendar.update`, `calendar.confirm` and `calendar.remove` name the entry as the app read it: `itemId`, `projectId` and `revision` (every occurrence carries its item's revision, `calendar/ical.ts`). The store refuses a stale revision (409 `calendar_conflict`, `conflict` in the app) and an entry in the trash (410, `not_found`). `update` changes the keys given; with `input` the server calculates again, records the calculation and binds the entry to it, and a day or time zone beside `input` is refused (`app_input`). A calculated deadline moved by hand needs `reason`, as in the Calendar, and its provenance names the app. `confirm` sets the entry verified, which is the member's act: the bridge sends it only from a live app, never a check mount. `remove` moves the entry to the Calendar's trash. A due task has no revision (`revision: null`) and the kit refuses to change it as an entry (`invalid`); it is changed with `tasks.save`.
- **The member's projects** (`projects.list`, the kit's `useProjects`) are the projects of this computer without the Assistant's own and the timekeeping ones, as ID and name. An app that reads tasks or the calendar may list them: both already carry these names.
- **The project's details** come from `project.details` (the kit's `useProject` and `projects.current`): the fields of the project's page with their labels in the app's locale, a date as `YYYY-MM-DD`. A field that names Back Office records (type `record`) gives their names, and IDs to read them with `permissions.backOffice`; `unavailable` counts those the member cannot open here (another directory, removed), which the project's page shows as not available. On a page of its own the answer is `null`. Saving the fields on the project's page announces `project`.
- **The project's matter and client** come from `project.records` (the kit's `useProjectRecords`): the Back Office records the project is assigned to, limited to objects the app may read. `context.project.id` is the server's workspace ID, the one tasks and calendar entries carry.
- **Changes** reach an open app through `db.changed`, which names the areas that changed (`records`, `tasks`, `calendar`, `project`); the kit re-reads what is on screen of those.

What the registry enforces is the frame, the imports, the scopes and the data model. How an app looks is the member's and their agent's choice, and nothing in the registry or the frame restricts styling. The skill asks the agent to design each app for its job, with its own layout and character (*Make it good to use* in `SKILL.md`), using the kit's components where they save work. The registry warns (`values_packed`) when code packs values as JSON, because what an app keeps belongs in Back Office fields.

So an app can never do more than its manifest lists, nor more than the member may do themselves, and its writes are in the signed history like any other.

### Secrets and other services

A service without a key the frame requests itself when the manifest sets `permissions.internet` (see the frame above). A service that needs a key the app reaches only through `web.fetch`, with the member's keys, which it never holds; `web.fetch` needs no `permissions.internet`, and `secret()` in a request of the frame's own stays the placeholder. `app.json` declares each secret under `secrets`: a name in capitals (`PEP_API_KEY`), what the member enters, and the hosts it may be sent to. Code names a secret as `secret("PEP_API_KEY")`, which is the placeholder `{{secrets.PEP_API_KEY}}`; the registry refuses a name the manifest does not declare (`secret_undeclared`) and a file that holds one of the member's values (`secret_in_files`).

- **Where values live.** The member enters a value on the app's page (`PUT /apps/:id/secrets/:name`, owner scope, so never an agent's token), with the hosts it may go to, which must be among those `app.json` declares. It is kept as a namespace of its own in the encrypted credentials vault that also holds the browser passwords and storage sign-ins of Settings > Credentials (`secret-store.ts`, `storage-oauth.vault`: one key, AES-256-GCM), never among the environment variables there, which every process of the assistant gets. No route answers with a value: `GET /apps/:id/secrets` lists names, descriptions, hosts, whose value is in use and whether it is shared. `legalwork_app_list` tells the agent the same, by name.
- **Asking for a value.** The member is asked in LegalWork's own secure card (`AppSecretCard`, `app-secret-card.tsx`), never in the chat's text or in the app's frame. The agent asks with `legalwork_app_secret_request`, which shows it in the chat the way `legalwork_browser_request_password` shows a website's login: a native form (`nativeFormRequest`, `native-form-request.ts`) whose metadata names the app and the key (`legalworkAppSecret`, `appSecretRequest` in `@legalwork/types/apps`), shown inline in the conversation by `NativeFormPanel`. The card saves through the window's connection with the owner-scope `PUT` (it needs `canApprove`, like the login card), and answers the form with a hidden `entered` only; the tool then reads `GET /apps/:id/secrets` and tells the agent whether a value is entered and where it may go, never the value. When the app's `web.fetch` answers `app_secret_missing`, the bridge asks the window (`requestSecret`), which shows the same card over the app, each missing key once however often the app sends, and sends the request again once a value is entered; only a key the member did not enter rejects with `secret_missing`. A hidden check mount asks nobody.
- **Sending.** `POST /apps/:id/data/web` (`secrets.ts`) puts each value in where the request names it (URL-encoded in the URL, as is in header values and the body), over HTTPS on the standard port, never in the host or a header name. Every secret used must be approved for the request's host; a request that uses none may go only to a host approved for one of the app's secrets. It is sent through the sandbox's outbound broker (public addresses only, DNS pinned, size and time limits). The answer is text, with every value (raw, URL-encoded, base64) replaced by `[secret]` and `set-cookie` dropped, so nothing reaches the frame, its console, the bridge activity the assistant reads, or a log. A missing value answers `app_secret_missing` with the name, which the bridge passes as `secret_missing`.
- **Sharing with the firm.** On publish the member ticks which secrets go with the app (`POST /apps/:id/share` with `{ secrets }`). They travel as the hub item's encrypted key (`hub_secrets`, AES-256-GCM, allow-list `"all"`), one JSON value `{ v: 1, secrets: { NAME: { value, hosts } } }`, never in the payload. **Share with firm** and **Stop sharing** on a published app, and changing or removing a shared value, rewrite that key (`POST /apps/:id/secrets/:name/share`, `POST`/`DELETE /api/hub/:id/secret`). An installer never stores it: its server reads it when the app sends a request (`firmSharedSecrets` in `firm.ts`) and keeps it in memory until the next round with the hub, which a change to the key pokes. A firm's shared value comes before the member's own. A data service older than this answers that keys attach only to MCP integrations; LegalWork says the firm's server must be updated (`app_secrets_not_supported`) and publishes nothing.

## Cost: what the performance rules mean here

The performance overhaul set rules for the whole app; the apps work follows them like this.

- **No read of the disk per request.** The registry keeps its index in memory (`AppRegistry.peek`): it is the folder's only writer, so `index.json` is read once. Every Back Office call an app makes asks the registry whether the app exists (`knows`), which now costs nothing.
- **One read per prompt or tool result.** The `apps` reminder takes the hook's `step` and shares its two reads (the window's open apps, the registry) through `sharedEventRead`, like the other reminder topics. The agent's side reads the registry without the icons' SVG text (`GET /apps?icons=0`).
- **Small engine plugins.** The agent tools import the contract alone (`apps/contract-schema.ts`), never `apps/schema.ts`, which also carries the kit's catalog. The engine evaluates plugin code in every process.
- **One line to the server.** The window's sync stream marks the `apps` and `apps-firm` queries stale (`kernel/sync-events.ts`); `useApps` has no listener of its own, however many components use it.
- **A hidden window pauses its reads.** A running app is told `db.changed` once, when the window is shown again. While an assistant is at work the window counts as shown, so reading and filling an app goes on.
- **Start-up.** The frame's runtime (Tailwind's compiler, the kit) is a chunk of its own, loaded with the first app that mounts. Test mounts of apps that were never tried wait for the window's first idle moment.
- **The packaged server.** `dist/apps/schema.js` (the contract with the kit's catalog, for the registry) and `dist/apps/contract-schema.js` (the contract alone, for the plugins) are built before `scripts/bundle-server.ts`, like the other schema bundles, so the server bundle holds no workspace import. Only these two files import `@legalwork/types/apps` at run time (`packaged-imports.test.ts`). `sucrase` and `@xmldom/xmldom` are runtime dependencies of the server and in the desktop's mirror of them.

## Icons and categories

- **Icon.** `icon.svg` is one self-contained SVG (`checkIcon` in `validate.ts`): no script, `foreignObject`, event handler or reference outside the file, at most 192 KB. A picture may be embedded as `data:image/png|jpeg|webp;base64`. The registry classifies it (`iconStyle` on the summary): a drawing in the surrounding colour only (`currentColor`, plain black or no paint) is a **glyph**, anything with colours, gradients or a picture of its own is a **full** app icon. Warnings: `icon_not_square`, `icon_text`.
- **Drawing it** (`app-icon.tsx`). The SVG text only ever travels inside a percent-encoded data URL. A glyph is drawn as a CSS mask in the text colour (rail, tabs, menus). In the App library every icon is a tile in the outline of a current macOS and iOS app icon (`APP_ICON_SHAPE`: continuous corners, radius 22.37 %), filled from top to bottom in one of the system colours, with a lit rim and no shadow. An app's glyph sits on it in white, on a colour picked from the app's ID; LegalWork's own apps and the categories each have a fixed colour (`BUILTIN_COLORS`, `CATEGORY_COLORS` in `app-library.tsx`), and the assistant's picture stands on a white tile. A full icon is shown as an image with rounded corners; a browser runs and loads nothing from an SVG it shows as an image.
- **Category.** `category` in `app.json` is one of `APP_CATEGORIES` (default `other`). LegalWork's own apps have no category: they stand in their own section. Summaries written before either field existed parse with the defaults (`glyph`, `other`).
- **The library** (`app-library.tsx`, `app-store.ts`) is laid out like an app store, with its sections in a sidebar of its own and the place kept in the address (`/apps?view=discover|installed|legalwork&category=…&app=…`). The store is what the firm publishes: the Firm App Store (`view=discover`) lists every category with its count, then one shelf per category that has apps, each with **See all** opening the category (`?view=discover&category=…`); no app is put up front. Older `view=categories` links land there. Installed is what is on this computer: previews, apps made here, firm apps installed here. LegalWork lists `BUILTIN_APPS` with their sidebar switch. Integrations are a page of the library (`/apps?view=integrations&section=mcp|plugins|storage`): an Apps | Integrations switch (`library-switch.tsx`) changes the page in place, and both pages draw the same frame from `library-frame.tsx` (a sidebar with the switch at its top, the page beside it), so the switch and the top of the page never move. Each page keeps its own content: the library its sections in the sidebar, Integrations its Browse and Installed list in the sidebar and its search and categories on the page. `AppsPage` takes the Integrations page from the route because it needs the settings stores; `/settings/extensions/…` redirects there and `integrationsRoute()` builds every link. A row opens the app's page inside the library; that page holds everything else that can be done with the app. Nothing in the library opens over the page: no dialog, no menu, and confirmations are asked inline. A firm app that is not installed on this computer is listed with what the hub listing carries, its ID and description, a generic tile and the category `other`.
- **For the agent:** the `legalwork-app-icon` skill (canvas, palettes, four tested templates, embedding a logo). The agent designs every app's icon itself. A picture the member gives it (attached to the chat, which saves its bytes under `.legalwork/attachments/`, a project file, or pasted SVG) is used as it is: an SVG keeps its shapes and colours and is only placed on the canvas and freed of what `checkIcon` refuses; a PNG or JPEG is embedded as data. `legalwork_app_register` answers with the category and how the icon was taken (`icon: "full" | "glyph"`).

## The assistant uses an open app

An app that runs in a project tab is usable by the member's assistant, with no screenshots and no clicking through the page. The path:

`legalwork_app_view` / `legalwork_app_use` (engine plugin, `legalwork-app-tools.ts`) → UI control bridge → the window's control actions `apps.view` / `apps.use` (`app-agent.tsx`) → the running frame, asked over the bridge (`AppBridgeAsk`, answered with `AppBridgeAnswer`; `app-live.ts` keeps the running frames per project) → the kit in the frame (`packages/app-kit/src/agent/`).

- **Controls describe themselves.** Every kit control calls `useAgentControl` with its kind, value, choices and a `set` that takes a plain value and calls the control's own `onChange`. A compound control (an amount with its currency, a list editor) speaks for its parts (`AgentClaim`). Nothing is typed or clicked: a date arrives as a date, a record by its name, resolved by the picker's own search.
- **The outline** (`outline.ts`) walks the document once: headings, text, alerts, every field as one line with label, kind, choices, value and its hint or error, every button with its state, tables row by row, an open dialog as what is in front. What an app built from plain elements is read from the document (`input`, `select`, `textarea`, `button`, links, and anything that shows a pointer); those are set with the events their handlers listen to. References (`f3`, `n2`, `b5`) stay the same while the element is on screen.
- **Use** (`use.ts`) sets the given fields in order and waits after each until the app has reacted (the document holds still, nothing asked of LegalWork is open, the field is not loading), so a choice can bring up the fields that follow it. Then it presses one button and waits for the app to come to rest. The answer says for every field what it holds now or why it took nothing, what the app did meanwhile (records saved, toasts, problems reported; `watchBridge`), and the outline afterwards.
- **What stays the member's.** The buttons of `ui.confirm` are marked (`data-lw-member-only`): the assistant sees the question and cannot answer it. File fields are named as something only the member fills. The app writes with the member's rights through its usual bridge, so scopes, validation and the history's "through this app" hold as for a person.
- **What the agent knows without asking.** The reminder topic `apps` (`readOpenApps`) lists the apps open beside the chat and the errors any of them ran into, and the project's previews that do not start. It rides on messages and tool results like the other app-state reminders. Fixed guidance is in the system text (`APP_USE_GUIDANCE`).

Only project tabs are reachable (the registry of running frames is per project); an app on a page of its own is not. An app that is not open is opened beside the chat; if its project is not on screen, the tool says so.

## Errors reach the agent

- A frame that fails to start, or an app that reports a problem while running, is reported to the registry (`createAppMount`). So is an app whose bundle cannot even be loaded into a frame (`app_load`).
- The member's notice reads "There is an error, but your assistant already knows." once that report has arrived, and the plain "ask your assistant" text when it has not.
- An agent at work reads the failure with its next tool result (`legalwork_app_register` waits for the first mount; the `apps` reminder carries what happens later).
- A preview remembers the chat that built it (`sessionId` of the registration). When it fails in a new way while that chat's agent is not at work, the server hands the chat a note of its own and lets the agent answer it (`tellSession` in `server.ts`, `previewFailureNote`). Once per way of failing; a saved app's failures reach agents through the reminder only.

## The adapter

`db.table(objectId)` offers `list`, `get`, `create`, `update`, `archive`, `restore`. The kit keeps the record each read returned. `update(id, patch)` sends that record's revision and, as `expectedValues`, what it last read of exactly the fields in the patch; the server then merges edits other people made to other fields and answers `back_office_field_conflict` only when the same field changed (`ConflictError` in the app, with the current record). `create` chooses the record's UUID in the frame and sends `create: true`, so a retry after a lost response writes nothing twice. Filtering, sorting and searching happen in the frame over the object's records, as the Back Office grid does.

## Data an app needs

`data.objects` declares objects and fields. `appModelAdditions(model, objects)` computes what the model lacks and the model with it added: new objects, new fields on existing objects (never required there), new select options. An existing field with another type or relationship is a conflict, reported at registration. When an app is opened and something is missing, the host shows what would be added and applies it through the model routes Back Office itself uses (`/back-office/model/preview`, `PUT /back-office/model`), which need model-administrator rights in a firm directory. Nothing is ever changed or removed.

## Renaming

The member names their own app on its page in the App library (the pencil beside the name; `POST /apps/:id/rename`, owner scope, a name the manifest allows: `APP_NAME_MAX`). The name is part of the app, so `AppRegistry.renameApp` makes the saved version one with that name: a snapshot of its own with the same code and icon whose `app.json` carries the name, under a new digest. A preview of the app is renamed the same way, and `app.json` in every working copy of it is rewritten, each copy's base moving to the renamed version. So the agent's next change neither brings the old name back nor is refused as behind, and a published app shows **Changes not published** until the member republishes. The version number stays. An app of the firm's is the firm's to name.

## Publishing

Saving puts a version into the member's App library; publishing puts the saved version into the Firm App Store, and only the member does either (`POST /apps/:id/share`, `DELETE /apps/:id/share`, owner scope; the UI says Publish, Republish and Unpublish). A published local app keeps its hub item in `hub`, with `hub.digest`, the digest of the saved version it published. `publication(app)` (`packages/types/src/apps.ts`) compares it with the app's digest: `current`, `changed` (saved since: the library says **Changes not published**, counts it under Installed and offers **Republish**), `unknown` (`hub.digest` is null: published before LegalWork kept it, or a version published from another computer; Republish is offered, not urged) or `none`. Following the hub keeps the digest only while the item is the version published from here (`publishedAs` in `firm.ts`).

An app is a Firm Hub item of kind `app` whose payload is its source files (`{ files: [{ path, contentBase64 }] }`, `app.json` at the root, the item's name being the app ID). The data service checks only that shape; it runs nothing. `GET /api/hub?kind=app` lists apps and `?all=1` leaves them out, so desktops that do not know apps are never handed one; a data service that does not know the kind answers 400, which the desktop reads as "no apps at this firm".

Every desktop that installs a firm app registers it like a local one: it is checked and compiled again there, and an app that fails is not installed. Apps run only on the member's computer; the firm syncs the package, and Back Office syncs the records.

## Adding to the kit

1. Add the entry to `packages/app-kit/src/catalog.ts` (name, signature, description).
2. Implement and export it from `packages/app-kit/src/index.ts` (`catalog.test.ts` fails until the two agree).
3. Run `bun apps/server/scripts/gen-apps-skill.ts` and `pnpm docs:generate` so the skill reference follows.

Removing or changing an export breaks registered apps. A change apps cannot survive needs a new `APP_RUNTIME` and a runtime that still serves the old one.

## Checks

```sh
pnpm --filter @legalwork/app-kit typecheck
pnpm --filter @legalwork/app-kit test
```

```sh
cd apps/server && bun test src/apps
```

```sh
pnpm --filter legalwork-server typecheck
```

```sh
pnpm --filter @legalwork/app typecheck
```

```sh
cd apps/app && bun test tests/apps.test.ts tests/app-store.test.ts tests/app-live.test.ts tests/app-agent-frame.test.tsx tests/app-library.test.tsx tests/app-icon.test.tsx tests/onboarding-sidebar.test.tsx tests/shell-config.test.tsx
```

```sh
cd data-service && pnpm test
```

## Before release

Check by hand in a packaged build, in English and German, light and dark:

1. **Update path.** Open a profile with saved custom app pins. Check their relative order and verify no sidebar question opens.
2. **New profile.** Check welcome, sign-in, mail and calendars, files and optional Office. Check that Home opens without any approval, sidebar, audio, research or first-project prompt.
3. **Rail.** Verify Home, Assistant, Files, Workflows, Back Office and More apps. Open, pin and unpin a built-in app, an installed page app and the App Store. Verify pins and drag order after reload.
4. **App library.** Firm App Store (categories, then shelves by category, no banner), Installed and LegalWork; nothing opens over the page. Apps | Integrations switches both ways in place: the switch and the top of the page stay put, the rail keeps App library selected, and an old Settings > Integrations link lands on the same page. Icons are crisp tiles without shadows in both themes.
5. **Build an app** from a one-line request ("an app for appeal deadlines"). A card appears in the chat early and the preview opens beside it while the assistant is still writing; it changes in place as the files change, without going blank, and the card says what is being built. The preview looks designed for its job, and **Save** puts it under **Installed**; it can be pinned and opened in another project. `.legalwork/preview.log` in the app's folder has the builds, starts and console lines. In a project, the app asks for the facts of the deadline, shows the day with the steps LegalWork took, and **Add to calendar** puts it into the project's Calendar, unconfirmed and with its calculation. The app's page in the App library lists Tasks and Calendar under **Access**.
6. **Ask the assistant.** An app calling `ui.askAssistant` in a project tab fills that chat's message box without sending; on the app's own page it shows the error.
7. **Assistant in an app.** With an app open beside the chat, "fill this in from the PDF" fills the fields and leaves confirmations to the member.
8. **Access keys.** Build an app that calls a service with a key: the app's page lists the key as not entered and the app says which key is missing; add it, and the request works without the key showing in the app, the chat or the preview log; change where it may go, and a request elsewhere is refused; remove it. Publish with the key ticked: a second member's copy works with it; **Stop sharing**, and the second member is asked for their own.
9. **Publishing.** Publish an app; a second member adds it from the Firm App Store, opens it and saves a record. Have the assistant change the app in another project (it copies it first), save the change: the library shows **Changes not published** and offers **Republish**; republish, and the second member gets the new version.
10. **Word and Outlook.** The add-in shows no sidebar question.

## Not built yet

- Files: file fields are shown in apps and edited in Back Office.
- Changing one occurrence of a repeating calendar entry from an app: a change applies to the whole series.
- The rest of the bridge: the project's files, search, the wiki, a verdict from the model.
- The assistant using an app that is open on a page of its own, or one whose project is not on screen.
- Downloads and printing from an app.
- A record-panel surface (an app as a tab of a Back Office record).
- An upload form for apps on the platform's Firm Hub page; admins choose "installed for everyone" there once it exists.
- Syncing a member's rail layout between their computers (it is kept per computer).
