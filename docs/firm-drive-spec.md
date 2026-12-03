# Firm drive: projects anywhere, access by folder

Status: draft for decision. Date: 2026-12-03.

## Goal

A firm that uses only LegalWork has a real document management system: a drive like Google Drive. A firm on SharePoint, Google Drive or a network drive works the same way in its own drive.

## The rule

- A project is a folder in a drive: any folder, at any depth.
- Whoever can open the folder gets the project: files, notes, tasks, reviews, calendar, recordings and details.
- Chats stay separate, as today: a chat is shared on its own.
- No projects inside projects.

## First question: "Where do your matters live?"

- Asked once by the firm admin, or by a solo user at first start.
- Choices: **LegalWork storage**, **SharePoint / OneDrive**, **Google Drive**, **Network drive**, **Only on this computer**.
- The answer is the default place for new projects. Every connected drive stays browsable, and a project can be created in any of them.

## Per storage type

| Where | Files kept by | Who decides access | Project data shared with |
|---|---|---|---|
| LegalWork storage | our platform | LegalWork folder sharing | people with folder access |
| SharePoint / OneDrive, Google Drive | the provider | the provider's folder permissions | people with folder access, matched by email |
| Network drive; Tresorit, Dropbox, Box sync apps | file server or sync app | the server or provider (we can't read it) | LegalWork project sharing, as today |
| Only on this computer | this computer | the user | nobody |

## LegalWork storage

- A plain drive: folders and files anywhere, nothing created automatically.
- Share a folder with people or the whole firm. Everything inside inherits the access, projects included.
- A restricted folder stops inheritance, for ethical walls ("everyone except X").
- Moving a folder changes who has access, so LegalWork confirms first ("3 people lose access").
- What's on this computer: projects you open, and folders you mark **Keep on this computer**. Everything else is browsed online.
- Basics: versions, trash and restore, an audit log, and search that respects access. Later: file locking and retention periods.

## SharePoint / OneDrive and Google Drive

- Browse the drive, create folders and projects anywhere.
- Reading access: LegalWork reads the project folder's effective permissions, inherited ones included, and gives the project data to those people:
  - Microsoft Graph: `GET /drives/{id}/items/{id}/permissions`
  - Google Drive: `permissions.list`
- Sharing: **Share** in LegalWork writes to the drive (Graph `invite`, Drive `permissions.create`). The drive stays the single source of truth.
- Limits:
  - Groups have to be expanded into their members, which needs admin consent.
  - An "everyone in the organisation" link counts as the whole firm; anonymous links are ignored.
  - Changes arrive by webhook or polling, a few minutes late.
  - SharePoint doesn't say which permissions are inherited.

## Network drives and sync apps

- Browse and create projects anywhere, as with any folder on disk.
- The server or sync app handles access to the files.
- Project data (notes, tasks, reviews) uses LegalWork project sharing, as today.
- Later option: a secret in the project's `.legalwork` folder, so whoever can read the folder gets the project. Caveat: someone who loses folder access keeps the secret until it is rotated.

## Only on this computer

- A choice when creating a project. The project isn't synced.
- Firm setting: whether local projects are allowed at all.

## Back Office link

- Any folder can be linked to a Back Office client or matter.
- The folder decides access to the files and the project. The record keeps its own access, and LegalWork warns when the two differ.
- Optional firm setting, off by default: a new matter creates `Clients/<client>/<matter>`.

## What changes from today

- **Files page:** the tree built from the Back Office (Matters / Clients / Projects) is replaced by the real drives. The place picker (b53d91fe6) goes away.
- **Share dialog:** for LegalWork storage, SharePoint and Google Drive it becomes folder sharing. Project sharing stays for network drives and sync apps.
- **Platform (`model-api`):** today it stores files per project, keeps no empty folders, and puts every shared project on every member's computer. It needs:
  - a folder tree with files outside projects;
  - folder permissions with inheritance and restricted folders;
  - downloading on demand.
- **Existing projects:** they start in the drive's root. An optional step sorts them by their matter link.
- **Assistant:** it still sees only the project folder and the folders connected to it, not the folders above.

## Open decisions

1. Restricted folders (ethical walls) in the first version?
2. When a linked folder and its matter record differ: the folder decides, with a warning?
3. Roles: Viewer / Editor / Manager, or keep "everyone with access edits" as today?
4. SharePoint / Google Drive: read permissions with a firm admin account, or check each member's own sign-in?
5. Network drives: project sharing now, and the folder secret later?
6. Sharing with people outside the firm (clients, opposing counsel): later?
