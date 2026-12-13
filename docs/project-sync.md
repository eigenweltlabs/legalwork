# Project sync (Eigenwelt Sync for Akten)

[EIG-208](https://linear.app/eigenweltlabs/issue/EIG-208). Platform side: `model-api`, branch `claude/project-sync` (`docs/project-sync.md` there).

## What users see

A project stays on its owner's computer until they choose **Share** next to the project name on Home. Sharing works like sharing a document in Google Drive or Notion: it is simply who has access.

- **Add people** at the top of the dialog: colleagues one by one, or **Everyone in your firm** (including anyone who joins later). Each shows in the list with a role (**Can view**, **Can edit**, **Can manage**) that opens to the other roles and **Remove**, the firm too. With the project's record at the firm, **Also the people of its matters** and who has it that way are there too. It is the people part of every Back Office record's Share dialog (`SharingPeople`, `back-office/record-sharing.tsx`). Admins get no automatic access.
- **What is shared**: a one-line summary (documents and folders, Tabular Reviews with their documents, notes, tasks, calendars, recordings, project details) that opens to switches. Anything left out stays on each computer. With Tabular Reviews on and documents off, exactly the documents the reviews review are shared.

There is no separate "stop sharing": when the owner removes the last person (and the firm) and saves, the dialog says the project will no longer be shared, and it goes back to being only on this computer.

Chats never sync with a project; a chat is shared on its own, through its own sharing.

Colleagues with access get the project on their computers without doing anything: a folder in their projects folder, the documents, notes, details and tasks. They can edit everything (viewers' changes are refused by the firm); the owner, a manager or a firm admin who can see it changes who has it, and only the owner the scope. A colleague can leave a project; it is removed from their computer and the firm keeps it.

Once shared, the button reads **Shared** with the faces of the others who have it (or the firm icon), and the sidebar row a quiet people mark. Syncing itself stays out of sight: only offline, sync problem, folder missing, paused or access ended replace it with a warning. Home shows a banner for anything that needs a decision. A colleague sees the same dialog read-only and can **Leave project**, which removes it from their computer.

## How it works

| Part | Where | How |
| --- | --- | --- |
| Identity | `project_links` in runtime.sqlite, and `syncProjectId` in `.legalwork/project.json` | A synced project gets a firm id. The id in the folder lets a pulled project be recognised in an existing folder (interrupted arrival, reinstall, folder added again) instead of becoming a second Akte. The owner's own folder is taken up again silently. A member's own project whose folder carries the id (the same folder on a shared drive) is not: `project_offers` records the question, nothing arrives and nothing is sent until the member chooses **Use this folder** or **Keep apart** (the shared project then gets a folder of its own). |
| Name, details, personalization | Project record on the platform, and the project's Back Office record | Local edits are queued (`project_outbox`) and pushed with their time. The platform keeps the newest edit per detail, including the project's writing instructions, so two colleagues editing different details both keep theirs. Personalization follows the Project details (`metadata`) switch. Clearing instructions syncs an empty prompt and restores global writing defaults on each computer. |
| Documents, notes, recordings | The project folder, compared three ways | `project-file-sync.ts` compares the folder, the firm's copy and what both last agreed on (`project_file_base`). Talks to the firm through the `StorageAdapter` interface (`eigenwelt-project-storage.ts`). The bytes move in 8 MiB chunks straight between this computer and the firm's storage over links the platform signs (`eigenwelt-projects.ts`); this computer checks the hash of what it uploads and downloads. |
| Tabular Reviews | `.opencode/legalwork/reviews/` in the folder; at the firm under `.legalwork/reviews/` | Their own switch, `reviews` (`project-review-sync.ts`): each review and each earlier run's snapshot (`history/`), compared three ways like documents, with what was last agreed kept in `project_review_base`. Moved as whole files over the same signed links, before the documents: each review tells the firm which documents it reviews, and with documents off, those are the documents that sync (here, and at the firm, which refuses the others). |
| Tasks | Back Office records (`tasks`) | Tasks are records of the firm's directory and travel with the record sync, not with project rounds; a project's tasks switch decides their sharing ([Back Office](back-office.md#tasks-and-calendar-entries)). |
| Recordings | Recorder, then the project folder | Finished recordings linked to the project are copied once into `recordings/` (audio and transcripts, never `meta.json`) and sync as files. |

Rounds start a few seconds after changes in a synced folder and after local edits, and at once when the firm pokes this computer (`eigenwelt-sync-events.ts`): while signed in, it keeps one server-sent event stream open to the platform (`GET /api/sync/events`). A poke says only that the firm's projects or tasks changed; the round pulls what changed, through the routes that check access. A project poke's round asks the firm's list which projects changed (`GET /api/projects?updatedSince=`) and goes through only those. A round through every project still runs on the first connection and after a gap, after changes on this computer, and from the timer. The first poke on every connection is a resync, so nothing missed while disconnected is lost; the stream ends before its token does and connects again with a fresh one. A resync that follows the platform's own end of a stream within 30 seconds goes through no project (nothing was missed), and a connection that keeps dropping gets two catch-ups in ten minutes. While pokes come, the minute timer only goes through every project every five minutes, counted from the last round that did; without them, it runs every minute as before. A project whose round fails is tried again alone, at most five times (after 1, 2, 5, 15 and 30 seconds). After a 429, no background round starts before the time the firm named (`Retry-After`; 60 seconds without one, five minutes at most). Tasks travel with the Back Office record sync; its pokes start those rounds.

A round does not list a project's documents whole each time: this computer keeps the firm's listing (`project_remote_files`) with the number of its last change, and asks only what changed since (`GET …/files?since=`). It lists whole once after each start, when the platform says what the project carries changed, and whenever a write finds the firm's copy other than the kept listing said.

The app hears the same way from its own server (`app-sync-events.ts`, `GET /sync/events`): every window keeps one server-sent event stream open, and an event says that projects or tasks changed on this computer (a round brought or sent something, a reminder came due, another window or an agent changed a task). The window then re-reads what it shows: sync states, a project whose files a round changed, the tasks, and the task notifications. The first event of every connection is a resync, so the window re-reads everything after a dropped connection. While the stream is open nothing is polled; without it (still connecting, or a server without the stream) the app asks every five seconds for sync states and every 30 seconds for tasks, as before (`kernel/sync-events.ts`).

### Documents: what happens when

- Changed here or remotely only: goes to the other side. Every upload and remote delete names the version it replaces; the platform refuses a stale one.
- Deleted remotely: moved to `.legalwork/sync-trash/<time>/` (kept 30 days).
- Deleted on one side, edited on the other: the edit wins and comes back.
- Edited differently on both sides: text a person writes (notes, `.md` and `.txt`) is merged as Git merges, by lines and, where both changed the same lines (a paragraph is one line), by words (`text-merge.ts`); sync keeps the text both sides last agreed on as the base (`project_file_base_text`). Only where both changed the same words, and for every other kind of file (Word, PDF), the firm's version keeps the name and this computer's version is kept next to it as `Name (Member, 2026-09-25 14.03).ext`, which syncs too. Home asks which version stays, with both a click away: **Keep both**, **Use theirs** (the copy goes) or **Keep mine** (it replaces theirs for everyone, and the copy goes); a removed copy goes to the sync trash, and its removal reaches everyone. A conflict is no state of the project: the Share button and the sidebar do not show it.
- Open in the editor while it changed (a colleague's edit synced in): unsaved typing is never replaced. Saving sends the text as loaded, and the file is merged the same way; the editor shows the merged text and says so. Changed in the same place: the editor asks, **Keep both** (yours as a copy beside it), **Use the other version** or **Keep mine**.
- More than 10 deletions (and half the files) at once here: held back until the user chooses **Delete for everyone** or **Bring them back**.
- Folder missing: sync pauses for that project; nothing is deleted.
- Not synced: hidden files and folders (`.legalwork`, `.opencode`, `.git`), Office lock files, temporary downloads, files over 256 MB, names another system cannot store. The last two are listed in the dialog.

### Tabular Reviews: what happens when

- Shared without documents: a document a review reviews syncs; the others stay on each computer. A document no review reviews any more leaves the firm (it stays on the computers that have it). Turning reviews off takes them, and the documents they brought, off the firm.
- Projects shared before the switch existed, and older LegalWork versions, share no reviews until the owner turns them on.
- A review changed on both computers is merged, not copied: name, settings, each column, each document and each answer cell separately. Where both changed the same part, the newer change wins; for an answer cell, the answer given later. An answer to a question changed meanwhile is marked out of date, as after an edit.
- An earlier run's snapshot is replaced whole; the later one stands.
- Deleted on one computer: removed on the others (into `.legalwork/sync-trash/`), unless it was changed there meanwhile.
- Stays on each computer: the chat a review was started from (chats are never shared), where its prepared documents are cached, its revision counter. A colleague opening a source prepares the document on their own computer.
- A review running on one computer is uploaded with a mark naming who runs it, renewed every round. Others see "Running on Anna's computer" and the progress, and cannot run, change, stop or delete it. Without a sign of life for 10 minutes the run counts as interrupted. The running computer takes changes from the firm once its run has ended; until then the others see its progress merged with their changes.
- A missing review folder brings the firm's reviews back rather than deleting them for everyone.

### Project personalization

Project personalization uses the project API rather than syncing the hidden `.legalwork/project.json` file. Initial sharing includes the saved prompt; later user or approved agent changes enter the same durable outbox. Unsent instructions stay intact when another computer's prompt arrives. Turning Project details off removes instructions from the service and leaves each computer's saved prompt alone; turning it on publishes the owner's current prompt. Existing shared projects with previously local instructions publish them once the upgraded service advertises an uninitialized prompt. Older services cannot acknowledge instruction writes: the outbox retains them and reports that the service needs an update.

### Tasks

Tasks are records of the firm's directory and travel with the Back Office record sync ([Back Office](back-office.md#tasks-and-calendar-entries)); project rounds do not carry them.

- Two people changing one task: merged field by field on the computer whose change came second. A field only one changed keeps that change; any other field both changed goes to the later change (status, due date, assignee, priority, tags, project); notes are only ever added. Title and description are merged as text. Where both changed the same words, the colleague's text stays, and the one whose change came second is asked, in a notification and on the task: **Keep both** (theirs stays, and yours is kept in the task's history), **Use theirs** or **Keep mine**.
- A task's sharing follows its project's tasks switch: switched on, whoever has the project has its tasks; switched off, a task is its owner's alone. Without a project, the firm's rule for tasks applies, plus the assignee.
- Moving a firm task into a project that does not share its tasks: only its creator can (the task is then theirs alone). Inbox tasks and colleagues' tasks cannot.
- A task in a project waits until the project's record reached the firm.

### Project records

Each project's details live in its Back Office record (`docs/back-office.md`, "Project records"); project.json holds a copy, and project sync keeps carrying that copy as the platform project's `fields`, so older LegalWork versions keep working. The id is one: the firm's project id is the record's id. After a round applies the firm's details, the project and its record are brought together field by field against what both last agreed on: a detail an older version changed at the firm goes into the record, and a change to the record goes into project.json and out as a `fields` edit. Changed on both sides, the record wins. Nothing loops: a value both already have is no change. An older version with the owner's role makes no record, so until the owner's computer updates, the project has no firm record (members' computers do not make one).

### Sharing

A project has one sharing, kept by the firm (`data-service/core/src/projects/record-sharing.ts`). Its project tables (`projects.owner_user_id`, `access` with `org_role`, `project_members`) decide who gets its content; its Back Office record decides who sees the record. For a project the firm stores that has a record, both always say the same: the firm entry is `access: org` with `org_role`, each person entry a `project_members` row, `view`/`edit`/`manage` is viewer/editor/manager, the owner is the owner of both. Group entries stay on the record only (the tables have no groups; groups match nobody yet).

- A project route (`POST /api/projects`, `PATCH` with `access`, `orgRole`, `members` or `memberIds`, `DELETE`) writes the record's sharing in the same transaction, as a signed Back Office change by the caller (`project.sharing`), which makes every computer read the directory again. `follows` stays. After `DELETE` (the owner stops syncing) the record is its owner's alone.
- A sharing change of the record (Back Office, or "apply to existing" on `projects`) writes the project's tables in the same transaction, and the project and its tasks move so every computer pulls them again. People must belong to the firm, and the firm's `sharing.projects` applies as on the routes.
- Where the two meet first (a record made for a project already at the firm, or a project shared whose record came first), the tables win and the record keeps its `follows`. Only the project's owner makes a record for a project the firm stores; a record of someone else's under a project's id refuses the project (`409`). A record from before this, whose entries differ from the tables, takes the tables' at its next write that does not change its sharing.
- A record that came first (a matter's automatic project, docs/back-office.md, "Automatic projects"): `POST /api/projects` under its id from whoever may edit the record makes the project for the record's owner (`projects.owner_user_id` is the record's owner, the caller gets the role following gives them) and gives it the record's sharing, so a matter colleague's Open project needs no new route (`recordFirst`, `withRecordSharing`). The owner opening it is the owner as always, and sends the record's sharing. Without edit on the record the id is taken (`409`). Two opens at once end with one project: the second insert finds the first and answers it. The owner's computer, holding a project of that id that is not at the firm yet, takes the firm's up as its own (`registeredCopy`) rather than making a second folder. An older desktop can't open a record-only project; once someone has opened it, it is offered to them like any shared project.
- One side alone works as before: a project without a record (its owner's computer runs an older version) is shared by the routes only; a record of a project the firm does not store (or stopped storing) by its own entries.
- Following: a project whose record follows is also visible to whoever can read one of the records its type's relation names (`matters` by default), with their role there, at most editor. It is part of the access filter (`projectVisible`, `projectRoles` in `projects/access.ts`), so the list, every project route, offers of shared projects, tasks and calendars follow it. It is narrower than the record's own evaluation (`backOfficeRecordRole`): one link deep, the matter readable directly (its owner, a firm entry or a person entry, not through what the matter follows), and only a relation of the type itself (a rule that follows records naming the project, `follow.objectId`, opens no content). A change of a matter's sharing, or of a project record's matters or `follows`, moves the projects concerned, so a computer that gained or lost one learns it in its next pull (`hidden`). Wikis are not affected.
- Who changes it: a manager (the owner is one), or a firm admin who can see the project, as for every record. Before, a firm admin needed the manager role like anyone else. Admins still get no access for being admins. The scope stays the owner's.
- Older LegalWork versions share through the routes and read `project_members`; their plain `memberIds` keep each listed member's role (new ones edit), so pushing their settings no longer resets roles. A project open to them only through following is visible to them too, since it is decided at the firm.
- The owner's computer does not copy the project's sharing into the record any more (step 2 did); a new record gets its type's rule, its owner's alone, and the firm then gives it the project's sharing.
- The Share dialog saves who has it through the project's record when this computer can read the record at the firm (`GET /back-office/records/<projectId>/sharing` in the team directory): `PUT` the record's sharing, and the firm writes the project tables in the same transaction. One channel writes the sharing, so the record's revision and the project's settings can't race each other, and `follows` (record only) is saved with the people. The scope then goes alone: `saveProjectSync` with the project's settings as they were and the new scope; the settings op then carries `sharing: false` and the push sends only the scope. Until the project and its record are at the firm (not shared yet, or the owner's computer older), the dialog saves through the project's settings, which now carry roles (`orgRole`, `roles`; sent as `members` with roles), and only the owner may edit there.
- `saveProjectSyncSettings` on this computer: the owner as before; a colleague (a manager, or an admin, checked at the firm) may change who has it but not the scope (`requireOwner`: "Only the project's owner can change what it syncs."), and the push never sends the scope for a colleague. Stopping sync stays the owner's. Who has a project shown on this computer comes from the firm's answer (`remoteSettings`), roles included, so a change made through the record shows after the next pull.

### The firm's sync switch

One firm policy, `records.sync` (`{ enabled }`, Policies > Sharing), decides whether a firm's records sync at all: Back Office records and projects. Once an admin set it, `backOffice.sync.enabled` and `sharing.projects` no longer count for that; `backOffice.sync`'s member lists still do. Until then each area follows its old key as before: Back Office `backOffice.sync` (default on), projects sync and `sharing.projects` only stops new sharing (and new projects at the firm, as before). Either needs an active subscription (`plan.entitled`); the policy can only be turned on with one (`records_sync_needs_subscription`).

- At the firm: `recordSync(entries, subscribed)` in `data-service/core/src/back-office/policy.ts` gives `on`, `off` or `unsubscribed` per area. Every project route but DELETE refuses a member whose projects are not `on` (`assertProjectSync`, `projects/wire.ts`): `org_policy_sharing_disabled` when off, `not_entitled` without a subscription. The owner may still stop a project. Wikis are not affected. A change of `records.sync` enters the Back Office signed history as `policy.permissions`, as a change of `backOffice.*` does.
- `GET /api/desktop/policy` sends the state as `recordSync: { backOffice, projects }` and answers the old keys to match, for desktops from before: `backOffice.sync.enabled` is Back Office's state, `sharing.projects` is `{ allow: false }` whenever projects are not `on` or sharing is off, and left out otherwise. Such a desktop then shows sharing as not allowed and its rounds are refused.
- This computer (`recordSyncState`, `apps/server/src/org-policy.ts`): while signed in to a firm that sends `recordSync`, projects not `on` hold project sync: a round sends and asks nothing for projects (no outbox, no list, no files, no calendar), records no new project at the firm, reports no error, and every synced project shows `local`. Nothing is deleted or removed, a colleague's copy included; the outbox stays. Sharing refuses (`org_policy_sharing_disabled`) and the Share dialog says why. A firm that sends no `recordSync` (older) leaves it to each request, as before. A change of the state announces the `server` scope, which schedules a round, so sync resumes when it turns on.

### Access ending, stopping, signing out

- Owner stops syncing: the project stays on the owner's computer as a local project. The platform drops its documents and tasks; colleagues' copies are removed. Shared again from the same project, it is the same project at the firm (this computer remembers its id, `project_stopped`, and the platform revives it for its owner): a copy held back takes it up again, and colleagues whose copy was removed get it back under its name, not as a second project.
- A member loses access: their copy is removed. If changes made there had not reached the firm, it is held instead and Home asks: **Keep it as my own project** or **Remove it**. Given access again, it syncs again. What both sides last agreed on is forgotten then (the firm's copy may have been dropped meanwhile), so nothing missing at the firm is taken as deleted there: the two are merged, and files that differ are kept both.
- A folder the member brought themselves (used as their copy) is never deleted: losing access or leaving turns it back into their own local project, and the owner's id in it is left alone. Only folders sync created are removed.
- Sign-out: copies that came from the firm are removed (the sign-out stops first if they hold unsent changes). The member's own synced projects stay and resume after signing in to the same firm.

## Checks

```sh
pnpm --filter legalwork-server typecheck
cd apps/server && bun test src
pnpm --filter @legalwork/app typecheck
pnpm --filter @legalwork/app test
pnpm --filter @legalwork/app test:i18n
pnpm --filter @legalwork/desktop test
```

`project-file-sync.test.ts` covers the comparison rules and path safety. `project-review-sync.test.ts` covers reviews between two computers: what stays local, merging answers and columns, out-of-date answers, deletion into the trash, a run watched elsewhere and merged when it ends, and a missing folder. `eigenwelt-projects.test.ts` covers the transfer over signed links: only missing chunks go up, no credentials go to storage, a file changed during upload is not committed, and downloads are joined from their chunks. `project-sync.test.ts` runs several computers against one in-memory platform: sharing, edits both ways, details per field, conflicts, losing access with and without unsent changes, stopping, resuming after a reinstall without a second copy, the same folder already being the member's own project (asked, kept apart, or used and kept on leaving), recordings, and tasks of local projects staying local.

End to end, two LegalWork servers (owner and member, each with the web UI) ran against the real platform routes on the integration Postgres, with Clerk stubbed. Verified: sharing from the dialog, the member's computer receiving the project with its documents, details and task, an edit and a detail going back, a conflict kept as two files with the banner, the member's read-only settings, removing the member (copy removed), and stopping sync.

## Limits

- Every synced project a member can see is on their computer; there is no on-demand download yet.
- Empty folders are not synced; folders exist through the files in them.
- Recordings arrive on other computers as files in `recordings/`, not in the Recordings section.
- In the browser-only web UI, a project removed by sync stays in the sidebar until reload; the desktop app reloads its list.
- Nobody can take over a project whose owner left the firm yet.

## Calendars

Calendar sharing defaults to enabled. Calendar entries are records of the firm's directory and travel with the Back Office record sync, not with project rounds; the project's calendar switch decides their sharing ([Back Office](back-office.md#tasks-and-calendar-entries)). Dated task projections additionally respect task sharing. See [Project calendars and deadline skills](project-calendars.md) for the APIs, calculation coverage, conflicts, reminders and rollout requirements.
