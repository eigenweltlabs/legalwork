# Project folders: manual test on two devices

A checklist for the `claude/global-files` branch: folder connections,
LegalStorage, connected storage, shared drive and sync-app folders, the folder
marker, sharing and legacy projects. Two devices: a Windows VM and a Mac. Each
item says where to act (**VM**, **Mac**) and what you should see. Use test data
only.

Sync rounds run every minute (every 5 minutes when the firm's service pushes
changes). "Wait a round" means up to 5 minutes; restarting the app forces one.

## 0. Setup

- [ ] Both apps run this branch's latest commit. The VM shuts itself down at
  21:00 UTC.
- [ ] **VM** is signed in as user A, **Mac** as user B, both in the same firm.
  The sharing tests need two different users. One user on both devices only
  tests the owner's side.
- [ ] Sync folders and drives available:
  - **Mac**: LegalStorage, Nextcloud, Tresorit (sync folder).
  - **VM**: LegalStorage, Tresorit Drive (T:), network drive S: (a share on
    the VM itself, so the Mac can't reach it).
- [ ] For hidden files: **Mac** Finder `Cmd+Shift+.`; **VM** Explorer
  **View > Show > Hidden items** (toggle it to compare).
- [ ] For section 4, add a connected storage on **one** device only: **Settings >
  Integrations > Files & storage > WebDAV**, your Nextcloud's WebDAV address and
  an app password (type it yourself). Leave the other device without it.

## 1. Creating projects

- [ ] **Mac**: **New project**, no folder. Expect **No folder chosen**; the
  project gets a plain folder on this computer, shown **Only on this computer**.
- [ ] **Mac**: **New project** with **Add folder…** > LegalStorage > a folder >
  **Use "…"**. Expect it marked **Main**, location **LegalStorage › …**.
- [ ] **Mac**: add a second folder from Nextcloud and a third with **Choose a
  folder on this computer…** (e.g. in Documents). Expect three rows: Main
  (LegalStorage), **Nextcloud › …**, **Only on this computer › …**.
- [ ] **VM**: **New project** with a folder on Tresorit Drive (e.g.
  `T:\<tresor>\Test-A`) and one on S:. Expect locations **Tresorit › …** and
  **S: / network drive › …**.
- [ ] New projects show no **Linked folders** on Home.
- [ ] **Make main folder** on another row: it moves to the top as **Main**; new
  files from a chat land there.
- [ ] **Remove from project** asks **Remove "…" from the project?**; the folder
  stays on disk. The last folder can't be removed.

## 2. LegalStorage folders (both devices)

- [ ] Use a LegalStorage folder both users may edit (shared in LegalStorage
  with **Can edit**). Add it to a project on **VM** and to one on **Mac**. Edit
  a file on **Mac**: expect the change on **VM** within about a minute, and back.
- [ ] Conflict: take **VM** offline (or quit the app), change the same file on
  both, reconnect. Expect the firm's version under the name and the VM's as
  `<name> (<your name>, <date> <time>).<ext>` beside it, on both devices.
- [ ] Deletions: delete up to 10 files on **Mac**: they go at once, to
  LegalStorage's Trash, and from **VM**. Then add 12 files, let them reach
  **Mac**, delete them there. Expect **12 deletions waiting**; **Allow** asks
  **Delete 12 files from "…" in LegalStorage?**; after confirming, they are in
  the Trash and gone on **VM**. (Held: more than 10 and more than half the
  folder.)
- [ ] View only: share a LegalStorage folder with user B as **Can view**; B adds
  it on **Mac**. Expect **View only**; the assistant only reads it. Change a
  file there in Finder: it goes back to the firm's version, your change stays
  beside it as `<name> (<your name>, <date> <time>).<ext>`, nothing uploads.
- [ ] No access: a LegalStorage folder B may not open, in a project A shares
  with B. Expect **No access** on **Mac** (see also 6).

## 3. Copy into LegalStorage

- [ ] **Mac**: on the **Only on this computer** row, **…** > **Copy into
  LegalStorage…**, pick a parent, keep the name, **Copy**. Expect **Copying
  into LegalStorage…**, then **"…" is now in LegalStorage**; the row is now
  LegalStorage, same place in the list; the original folder is unchanged;
  hidden files (e.g. `.DS_Store`) are not copied.
- [ ] Stop it halfway (quit the app during a big copy), start again, copy again.
  Expect already copied files skipped.
- [ ] Rows in Nextcloud, Tresorit or S: offer no copy option.

## 4. Connected storage stays online (the device with the WebDAV connection)

- [ ] Add a folder from the WebDAV connection to a project. Expect **Online**
  with a cloud icon; hover: "Not on this computer. The assistant reads and saves
  its files through the connection." Nothing is downloaded to this computer.
- [ ] **…** menu has no **Open in Finder/Explorer**. With it as main folder, the
  sidebar's **Reveal in Finder** is missing.
- [ ] Chat: "List the files in <folder>", "Summarize <file>", "Change <file>:
  …", "Save a new memo into <folder>". Expect it uses the storage tools, saves
  back into the online folder, and says where it saved. Check in Nextcloud's
  web UI.
- [ ] Share the project with the other user. On the device **without** the
  connection, expect **No access** (with the hint to set up the storage).
  Then **Share with team** for that connection (admin) and sign in there:
  expect **Online**.
- [ ] **Copy into LegalStorage…** on the online row: expect it downloads once
  and the row becomes LegalStorage.
- [ ] Turn the connection off in Settings: expect **No access**, the chat says
  the folder is unavailable instead of treating it as empty.

## 5. Shared drive and sync-app folders (the core of the marker work)

Projects owned by user A on **VM**, shared with B on **Mac**, unless noted.

### Found automatically by the marker

- [ ] **VM**: project with `T:\<tresor>\Test-A` (Tresorit Drive), share it
  with B (**Folder connections**: on). Within a round expect
  `.legalwork-folder.json` in that folder on **VM** and, via Tresorit, in the
  Mac's Tresorit folder.
- [ ] **Mac**: the project arrives; the folder shows **Ready** (no **This may
  be it**) at the Mac's Tresorit path. Tresorit is not a "sure place", so this
  is the marker at work.
- [ ] Ask the assistant on **Mac** to list and edit a file in it: changes reach
  **VM** through Tresorit.

### Marker hidden

- [ ] **VM**: on S:, share a project folder. Expect the marker hidden in
  Explorer (visible only with **Hidden items** on).
- [ ] **VM**: on Tresorit Drive the marker stays visible. Expected: Tresorit
  Drive drops the hidden attribute after upload.
- [ ] **Mac**: the marker is a dot file, hidden in Finder by default.
- [ ] Add the same S: folder to a second project shared with B. Expect the
  marker to list both connections and still be hidden.

### Marker missing or deleted

- [ ] **VM** (owner): delete the marker in a shared folder. Expect it back
  within a round, hidden again.
- [ ] A project shared before this update: expect a marker after the first
  round on the owner's device.

### Offered, not taken

- [ ] **Mac** as owner (user B): share a Nextcloud folder with A. **VM** has no
  Nextcloud: expect **Folder missing** with "Not found on this computer. Sync
  it or connect the drive, or choose where it is." and **Choose folder…**.
- [ ] **VM**: **Choose folder…** on any other folder. Expect "This is another
  folder. Choose Nextcloud › … on this computer."
- [ ] **VM** owner shares a folder on S:; on **Mac** expect **Folder missing**
  (the Mac can't reach S:), never a wrong folder.
- [ ] Optional (Nextcloud client on VM, or a second Mac user): the folder in a
  personal place with the same name but no marker shows **This may be it: …**
  with **Use this folder**, not **Ready**.

### Moved or renamed

- [ ] **VM** (owner): rename `Test-A` to `Test-A renamed` in Tresorit. Expect on
  **VM** **Folder missing** with "The folder was moved, renamed or deleted.
  Choose where it is now." and **Choose folder…**.
- [ ] **Mac**: **Folder missing** too (it looks where the folder was). There,
  **Choose folder…** on the renamed folder is accepted by its marker although
  the name differs; that choice stays on the Mac. (Or wait for the next step.)
- [ ] **VM**: **Choose folder…** > the renamed folder. Expect **Ready**, same
  connection (no new row on **Mac**). On a Mac that didn't choose by hand, the
  folder is **Ready** at the new name within a round.
- [ ] **VM**: **Choose folder…** on a folder only on this computer (e.g.
  `C:\Users\…\Documents\x`). Expect "A folder only on this computer can't be
  shared. Choose the folder on its drive or in its sync app, or stop sharing it
  first."
- [ ] **VM**: **Choose folder…** on another folder of the same project. Expect
  "This folder is already connected to the project."
- [ ] Turn the folder's sharing off, then **Choose folder…** on a local folder:
  allowed now.

### Sharing switched off and removed

- [ ] **VM**: turn the folder off under **Folder connections**. Expect it to
  leave B's project on **Mac**; files stay in Tresorit; it stays on **VM**.
- [ ] **VM**: **Remove from project** a shared folder. Expect it gone on both;
  no file deleted anywhere.

### Other direction and mixed types

- [ ] **Mac** owner (B) shares a folder in the Mac's Tresorit sync folder with
  A. **VM** finds it on Tresorit Drive: **Ready**. (Tests sync folder ↔ Drive
  and whether a marker written on the Mac uploads.)

## 6. Share dialog

- [ ] **What is shared** lists **Folder connections** first, each with a switch
  (on by default), then reviews, notes, recordings, calendar, tasks, details.
- [ ] Below it, always visible: "**"…" is only on this computer, so it isn't
  shared.**" with **Copy into LegalStorage…** for each local-only folder.
- [ ] Choose B for a project with a LegalStorage folder B can't open. Expect
  "**Ben can't open "…". Share the folder in LegalStorage too.**" with **Share
  folder…**; after saving with the gap, the dialog stays open with the note.
- [ ] Folders outside LegalStorage show an **ⓘ**: "LegalWork can't see who can
  open this folder…".

## 7. Recordings

- [ ] **Recordings** is off at first. Turn it on, make a short recording
  linked to the project on **VM**. Expect it on **Mac** under **Recordings**,
  marked **From** user A. Rename it on **VM**: the name follows on **Mac**.
- [ ] **VM**: remove the recording from the project. It asks first; it goes
  from **Mac** too and stays in A's **Recordings**.

## 8. Legacy projects (only if a device still has projects made before folders)

- [ ] An unshared legacy project moves to folders at start: its project folder
  is **Main**, linked and connected folders become folders, notes stay.
  `.legalwork/project.legacy.json` holds the old record.
- [ ] A shared legacy project, or one with `AGENTS.md`, stays as it was:
  **Project folders** shows **Main project folder** plus connected folders;
  **Linked folders** still works there.
- [ ] A legacy project whose folder is unreachable at start moves at a later
  start.

## 9. Offline, sign-out, leaving

- [ ] **Mac**: switch Wi-Fi off. LegalStorage rows show **Not connected**;
  edits go up after reconnecting.
- [ ] **Mac**: B uses **Leave project**. The copy goes; no file in Tresorit,
  Nextcloud or LegalStorage is deleted.
- [ ] **Mac**: sign out of the firm with shared projects present. Project
  copies leave; files in sync-app folders and on drives stay untouched.
  Unsent changes block sign-out with a count unless forced.

## 10. Which sync apps carry the marker (settle the unknowns)

Write a shared folder's marker on one device and look for it on the other.
Note the result in `docs/projects-and-legal-storage.md` (§3, Sharing).

- [ ] Tresorit Mac sync folder → VM Tresorit Drive (section 5, other direction).
- [ ] Nextcloud: expected to sync (default since 2018). Needs Nextcloud on VM.
- [ ] OneDrive (built into Windows; needs a Microsoft account on both): hidden
  marker on **VM** → does it reach **Mac**? Sources disagree.
- [ ] Google Drive for desktop (optional): same test; also set Drive to
  English on one device and German on the other and share a folder in
  **Shared drives**: expect **Ready** on both (top folder in any language).
  A folder of that name in **My Drive** without a marker: **This may be it**.
- [ ] SharePoint library synced on both (optional): Mac calls it SharePoint,
  Windows OneDrive. Expect them treated as one service: **Ready**.
