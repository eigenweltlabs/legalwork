# LegalWork Apps

Small web apps a member's agent writes into a folder, which LegalWork checks, mounts in a sandboxed frame and lets work with Back Office records. The user guide is [user-guide/apps.md](user-guide/apps.md); this note is for people changing the subsystem.

## The pieces

| Piece | Where | What it does |
|---|---|---|
| Contract | `packages/types/src/apps.ts` | The manifest (`app.json`), issues, summaries, the bridge protocol, the Firm Hub package, `appModelAdditions`, `resolveAppImport`. |
| App kit | `packages/app-kit` | What an app imports (`@legalwork/app-kit`): the Back Office adapter `db`, hooks, components. Also the runtime that runs inside the frame and the frame's fixed document. `src/catalog.ts` lists every export as data. |
| Registry | `apps/server/src/apps` | Checks a folder against the contract, compiles it, keeps a snapshot per app, serves bundles, takes mount reports, follows and shares Firm Hub apps. |
| Agent tools and skill | `apps/server/src/opencode-plugins/legalwork-app-tools.ts`, `apps/server/resources/core-opencode/skills/legalwork-apps` | `legalwork_app_register`, `legalwork_app_list`, `legalwork_app_issues`; the skill that tells the agent how to write an app. |
| Host | `apps/app/src/react-app/domains/apps` | The frame (`AppFrame`), the bridge handlers, the check runner, the Apps page, the app page and the project tab. |
| Rail and onboarding | `apps/app/src/react-app/shell/shell-config.tsx`, `domains/session/sidebar`, `domains/onboarding`, `domains/apps/builtin-apps.ts` | Built-in pages and apps are one kind of rail entry (`navOrder` holds built-in keys and `app:<id>` keys); the page of all apps lists both with the same cards; onboarding lets a new user choose. The App library is not one of the entries: a fixed link ends the rail's list (`main-action-rail.tsx`), and Customize navigation > Add apps… and `legalwork://app/apps` links open it too. |
| Firm Hub kind | `data-service/core/src/hub` | The kind `app`: an app's source files as a hub item. |

## The registry is the only gate

A member's agent may write any files anywhere. LegalWork has an opinion only when a folder is registered (`POST /apps/register`, or the agent's `legalwork_app_register`):

1. **Check.** The manifest parses; every file has an allowed type and a safe path; the code compiles (sucrase: TypeScript and JSX to CommonJS modules); imports name only `react`, `@legalwork/app-kit` (and only names in the kit catalog) or the app's own files; the entry has a default export; the icon is a plain SVG; every Back Office object the code names is in `permissions`; every object in `permissions` exists in the model or is declared in `data.objects`; what the app declares can be added to the model.
2. **Answer.** Problems go back as `AppIssue`s: a stable code, a message, the file and line, and a hint that says how to fix it. A failed registration changes nothing.
3. **Snapshot.** What passed is stored with its SHA-256 digest. LegalWork mounts that snapshot, never the folder, so what runs is what was checked. Changing the folder changes nothing until it is registered again.

   An agent's registration is kept as a **preview** (`preview: true`): the same checked snapshot, shown to the member in a project tab (`AppProjectTab`, opened by `useAppPreviewTabs`), but not the app. `POST /apps/:id/save` makes it the app, or its new version; `DELETE /apps/:id/draft` drops it. Both need the owner scope, which the app window has and an agent has not: saving is the member's decision. Until then the library, the rail and the Firm Hub keep the version saved before. "Add from folder…" in the library registers outright.
4. **Mount report.** A window test-mounts every new snapshot hidden and without writing (`mode: "check"`), and every real mount reports too. `health` goes from `unchecked` to `ok` or `failing`, and what the app reported (render errors, rejected promises, blocked network calls, refused bridge calls) is kept as issues. The agent's register tool waits for that first report, so runtime failures reach the agent the same way static ones do.

The skill's reference (`skills/legalwork-apps/references/contract.md`) is generated from the manifest schema, the registry's issue codes and the kit catalog (`apps/server/scripts/gen-apps-skill.ts`); a test fails when it is stale. The agent is told the same rules the registry enforces.

## The frame

The host renders `<iframe sandbox="allow-scripts allow-forms" srcDoc={APP_FRAME_DOCUMENT}>`:

- **No same-origin.** The frame has an opaque origin: no access to the app window, its storage, the desktop bridge or the local server's tokens. The app window itself has no CSP and holds the desktop bridge, and the local server answers any origin that presents its token, so app code must never run there or learn a token.
- **No network.** The document's CSP has `connect-src 'none'` and loads nothing from a URL. Electron additionally refuses navigations of preview frames (`apps/desktop/electron/app-url.mjs`).
- **A constant document.** Nothing app-specific is written into the HTML. The frame's bootstrap asks for a `boot` message and gets the styles, the Tailwind theme, the scripts (Tailwind's in-browser compiler, the kit runtime) and the app's compiled modules, which it runs as blob scripts of its own. No app or library text is ever parsed as markup.
- **`allow-forms`** only so that submit events fire; `form-action 'none'` blocks every real submission.
- **No navigation.** The frame's document is `about:srcdoc`, so the browser would resolve a link against the app window's address and navigate the frame there. The runtime takes link clicks instead (a `#place` scrolls, a `legalwork://app/back-office/…` link opens the record), and the desktop refuses every other navigation of the frame (`allowsPreviewNavigation`, which also holds when the frame is already gone).

Styling: the frame gets the design tokens (`packages/ui/src/styles/tokens.css`), Inter as a data URL, and `packages/app-kit/src/theme.css`, which maps the same semantic utilities the main app has (`bg-background`, `text-muted-foreground`, …). `@tailwindcss/browser` compiles the classes kit components and the app use, inside the frame.

## The bridge

The frame's only way out is `postMessage` to its parent (`AppBridgeRequest` → `AppBridgeResponse`; notices `boot`, `ready`, `issue`, `title`; events `db.changed`, `context.changed`). The host:

- accepts messages only from the frame it rendered, and validates every message and every call's parameters with the contract's schemas;
- checks the app's `permissions` before anything else (`scope` error), then forwards to the native Back Office routes with the member's own access: `db.schema` → `GET /back-office?schema=1`, `db.list` → `GET /back-office/records/:object`, `db.get` → `GET /back-office/record-page`, `db.save` → `POST /back-office/records`;
- adds `?app=<id>`, so the write is journaled as coming through that app (`actor.agentId = "app:<id>"`). That also puts apps under the rules for agent writes: no removing saved time entries, no private workday bookings;
- refuses writes in a check mount (`dry_run`).

What the registry enforces is the frame, the imports, the scopes and the data model. How an app looks is the member's and their agent's choice: the kit's components and the theme's colours are the default the skill suggests, and nothing in the registry or the frame restricts styling. The registry warns (`values_packed`) when code packs values as JSON, because what an app keeps belongs in Back Office fields.

So an app can never do more than its manifest lists, nor more than the member may do in Back Office, and its writes are in the signed history like any other.

## Cost: what the performance rules mean here

The performance overhaul set rules for the whole app; the apps work follows them like this.

- **No read of the disk per request.** The registry keeps its index in memory (`AppRegistry.peek`): it is the folder's only writer, so `index.json` is read once. Every Back Office call an app makes asks the registry whether the app exists (`knows`), which now costs nothing.
- **One read per prompt or tool result.** The `apps` reminder takes the hook's `step` and shares its two reads (the window's open apps, the registry) through `sharedEventRead`, like the other reminder topics. The agent's side reads the registry without the icons' SVG text (`GET /apps?icons=0`).
- **Small engine plugins.** The agent tools import the contract (`@legalwork/types/apps`), never `apps/schema.ts`, which also carries the kit's catalog. The engine evaluates plugin code in every process.
- **One line to the server.** The window's sync stream marks the `apps` and `apps-firm` queries stale (`kernel/sync-events.ts`); `useApps` has no listener of its own, however many components use it.
- **A hidden window pauses its reads.** A running app is told `db.changed` once, when the window is shown again. While an assistant is at work the window counts as shown, so reading and filling an app goes on.
- **Start-up.** The frame's runtime (Tailwind's compiler, the kit) is a chunk of its own, loaded with the first app that mounts. Test mounts of apps that were never tried wait for the window's first idle moment.
- **The packaged server.** `dist/apps/schema.js` (the contract with the kit's catalog, for the registry) is built before `scripts/bundle-server.ts`, like the other schema bundles, so the server bundle holds no workspace import. `sucrase` and `@xmldom/xmldom` are runtime dependencies of the server and in the desktop's mirror of them.

## Icons and categories

- **Icon.** `icon.svg` is one self-contained SVG (`checkIcon` in `validate.ts`): no script, `foreignObject`, event handler or reference outside the file, at most 192 KB. A picture may be embedded as `data:image/png|jpeg|webp;base64`. The registry classifies it (`iconStyle` on the summary): a drawing in the surrounding colour only (`currentColor`, plain black or no paint) is a **glyph**, anything with colours, gradients or a picture of its own is a **full** app icon. Warnings: `icon_not_square`, `icon_text`.
- **Drawing it** (`app-icon.tsx`). The SVG text only ever travels inside a percent-encoded data URL. A glyph is drawn as a CSS mask in the text colour (rail, tabs, menus) and in white on a gradient tile picked from the app's ID (App library). A full icon is shown as an image with rounded corners; a browser runs and loads nothing from an SVG it shows as an image.
- **Category.** `category` in `app.json` is one of `APP_CATEGORIES` (default `other`); LegalWork's own pages are mapped in `BUILTIN_CATEGORIES`. Summaries written before either field existed parse with the defaults (`glyph`, `other`).
- **The library** (`app-library.tsx`, `app-store.ts`) lists previews, local apps, firm apps and built-in pages as one set of items: a featured item, category filter, search, shelves by origin, and a detail dialog that holds everything else that can be done with an app.
- **For the agent:** the `legalwork-app-icon` skill (canvas, palettes, four tested templates, embedding a logo). `legalwork_app_register` answers with the category and how the icon was taken (`icon: "full" | "glyph"`).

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

## Sharing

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
cd apps/app && bun test tests/apps.test.ts tests/app-store.test.ts tests/app-live.test.ts tests/app-agent-frame.test.tsx
```

```sh
cd data-service && pnpm test
```

## Not built yet

- Files: file fields are shown in apps and edited in Back Office.
- The assistant using an app that is open on a page of its own, or one whose project is not on screen.
- Downloads and printing from an app.
- A record-panel surface (an app as a tab of a Back Office record).
- An upload form for apps on the platform's Firm Hub page; admins choose "installed for everyone" there once it exists.
- Syncing a member's rail layout between their computers (it is kept per computer).
