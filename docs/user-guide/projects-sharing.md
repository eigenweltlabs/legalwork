# Projects and sharing

Open in LegalWork: [Projects](legalwork://app/projects).

A project is the working context for a matter or other body of work: its files, details, notes, tasks, reviews, calendar and chats. Use the visible project navigation to choose the available surface.

## Create and set up a project

Choose **Link Matter** to search by matter name, client or file number. Each result shows its clients and file number below the matter name. Recently selected matters appear first when you open the picker; other matches are alphabetical. These local preferences are separate for each account and directory. Use the arrow keys and Enter to select a result, or click it. Select several matters when the template allows it; selections are applied immediately to the project draft. Remove one with its small remove button.

If a matter is missing, choose **Create a new matter** in the search results. Your search supplies its starting name. The compact form initially shows **Name**, **Clients**, **File number**, any additional required fields and fields constrained by selection rules. It uses the same field configuration as **Create** in Back Office, which a model editor can adjust under **Back Office > Data model > Matters > Settings**. **More details** reveals the remaining fields. Choose clients with search, arrow keys and Enter; their selection applies immediately without an Apply step. A missing client can be created from that picker without losing the matter draft. Use **Create and select**, or **⌘Enter** on macOS (**Ctrl+Enter** elsewhere), to save the record you are creating. Plain Enter in the name or file number does not save the form. The form explains that the matter remains in Back Office if you later cancel the project. The new matter is selected automatically, and the chosen folder and other inputs stay in place. Finish with **Create project**.

For a direct client link, choose **Link Client**, search by name and select a result. Choose **Create Client** to create a missing client. Escape closes the picker. Remove a selection with its ×. Each quick action fills its named field and uses that field’s selection rules.

All links are optional. Existing records can be selected with read access; creating a new one requires Back Office editing permission. The template's selection rules remain in effect. Unavailable or archived records cannot be newly assigned. If project creation fails, its selections stay in the dialog. A matter explicitly created with **Create and select** remains in Back Office if you later cancel the project. For an already initialized project folder, change its linked records from **Project Home** instead.

Under **Project folder**, choose the project's folder: select a folder on one of your drives, or select **New folder** and name it. The folder's name is the project's name. See [Projects in folders](files-documents.md) for the drives and the rules. After creating the project, connect further folders, including folders in connected storage such as SharePoint or Google Drive, on its **Files** page. The project's own folder is its **Main project folder**: the assistant works there and saves new files there.

LegalWork keeps its engine files and project state in its own local application-data folder. When you choose an existing document folder, your documents stay there. For a project without a chosen folder, LegalWork creates a local **files** folder for its documents. Downloads, saved recordings and exported images go to the project's document folder; temporary processing files stay in local project storage.

Upgrading moves the existing `.opencode` and `.legalwork` folders, including saved project data, attachments and wiki references. Saved chats keep their identities. Wait for migration to finish before running a chat or scheduled task. If you remove a local project from the project list and later add the same document folder, LegalWork reconnects its retained local project data. A disconnected document drive still needs to be reconnected to open or save the documents on it.

During migration, the startup screen shows the current stage and project, with actual file, byte or chat counts. The progress bar measures the current stage; it is not an estimate of time remaining. While LegalWork is still finding the total, the bar shows activity and the amount already processed. Keep LegalWork open until migration finishes. If migration reports an error, restart LegalWork to resume; do not delete its data or recovery copies. An unavailable document folder remains pending until it is reconnected.

**Set up from existing files**, when selected, starts an assistant chat to inspect the chosen material and establish the project. It can fill supported project details, identify concrete tasks and add useful source notes. It needs an existing folder chosen as the project. Leave it off to create the project without starting that work. Review any extracted details and dates against their sources.

On **Project Home**, open **Project details**. Click **Not set** beside a record field or click a linked record’s name to open its dropdown. Search for a record or choose **Create** to add one. A single selection saves immediately. For a field that allows several records, each click saves the link and leaves the picker open. Clients from linked matters appear with **via [matter name]** unless already linked directly.

In **Customize fields**, choose **Add field**, enter its **Field name** and choose its **Field type**. For a selection field, enter its comma-separated options. For a record field, choose the Back Office object it links to. Save the fields, then enter values in **Project details**. During project creation, you can also use the template’s quick actions to link records.

In **Customize fields**, a record field's optional **Selection settings** hold single/multiple cardinality and selection rules. Its name applies only in this project: a People field called Witnesses still selects People records. Choose the witnesses in **Project details**. Click a linked name to change the selection or its arrow to open the record in Back Office. Each × removes only that link, leaving the record and other links intact. Unavailable records are marked without showing copied names. Links from another directory cannot silently be reassigned to the current one.

During project creation, **Template: …** supplies the starting fields; Add selects actual records. Changing the template keeps entered values and custom fields and replaces empty suggested fields. **No template** starts without suggested fields and does not erase your entries. On Home, the selector inside Customize says **Choose a template to apply…** because it applies fields without claiming which template the project previously used.

Project edits keep the starting version while an editor is open. If another window changes the project, saving keeps your draft and reports the conflict instead of overwriting newer data. **Load latest fields** (or **Load latest value** for an inline value) replaces the draft with current data so you can edit again. Cancel leaves the saved project unchanged.


In **Settings > Customization > Projects**, edit a template. For each Back Office field, open **Selection settings**, enable **Show as a quick action**, and save. This works for named roles and custom objects. Legal Matter offers **Link Matter** and **Link Client**. Internal Project and Research & Analysis offer **Add Project owner** to assign someone on the firm’s team. Contract & Deal offers **Add Counterparty** for the organisation on the other side and **Add Project owner** for the person handling the work. Linking a matter already makes its clients available. Use the direct Client field for a separate project assignment. Template changes apply to new projects. To change an existing project, use **Project Home > Project details > Customize fields**.

On **Projects**, use **Filter** to choose a metadata field. Record fields offer searchable record names, **Is**, **Is not**, **Is empty** and **Is not empty**. Several selected records match any of the selected choices. Saved filters follow record identities, so renaming a client does not break them. Only records available in the current directory are offered.

### Filter a record field's choices

Open **Project Home > Project details > Customize fields** and choose a Back Office object as a field's type. Under **Selection rules**, choose **Add rule**. Each row reads from **Field** to **Condition** to **Value**, for example, Organisation type | is | Court or Public authority. The value button opens the searchable picker. With several rules, choose **All rules** or **Any rule** after **A record must match**. The count below previews how many current records will be available in the project picker; it does not select or assign any records. The value picker uses the current model options, including user-created types and custom objects. Search and edit choices without losing your position in the field editor. Remove all conditions to allow all accessible records. Save the rules, then choose the records in **Project details**.

The starter Responsible and project-owner fields require Active people with one of the initial team-member types. A new person of an allowed type becomes selectable automatically. After adding another team type, add it to the field's Type filter or remove that restriction as appropriate. Court / authority accepts organisations typed Court or Public authority. A responsible-partner field can target People with Type Partner and Active Yes. Choose multiple records for a matter-team field.

Filters constrain new selections. If someone later becomes inactive, changes type, or falls outside a changed filter, their existing assignment stays attached and can be opened or removed. Removing a selection and saving means adding it back requires matching the current filter. The assistant's eligible-record search and metadata writes use the same rules. Filters are saved with the field definition and travel with project metadata sync. Project-list filters remain available to find projects by their selected records.

## Use the project pages

| Page or section | How to use it |
| --- | --- |
| Home | Start a chat, inspect project details, notes, linked folders, recordings and upcoming deadlines. |
| Files | Browse every folder connected to the project, connect more folders and open supported editors. Linked storage keeps its own connection and save rules. |
| Chats | Find and reopen this project's conversations. |
| Tasks | Track and assign work belonging to the project; open a task to change its status or attach a result. |
| Calendar | Review dates and supporting deadline records. |
| Tabular Review | Create or reopen a saved document-comparison table. |
| Dashboards | Open saved live dashboards or snapshot reports. |
| Back Office tab | Choose **+ > Back Office** in the workspace tab bar to use the directory in your workspace. |

On **Project Home**, expand **Scheduled tasks** below **Project details**. Select a task to open its schedule and run history in **Scheduled**.

On **Project Home**, open **Personalization** to review the project's instructions. When you ask the assistant to change them, it saves the update directly. Clearing the project instructions restores the global defaults.

Open **Project Home > Notes** to see saved project notes, including ones created by the assistant. The list refreshes after a note is added. Notes provide reusable project context. A new chat does not automatically treat details from earlier chats as established facts.

## Project folders

Open the project's **Files** page to see **Project folders**: every folder connected to the project in one list. The folder the assistant works in is marked **Main project folder**. Each row shows where the folder is: **This computer**, **Network drive** with the drive's name, the cloud service (such as **Google Drive**), or the connected storage and path. Select a folder to open it and browse its files. Use the folder names at the top to go back. A project that has only its project folder opens straight into it; choose **Project folders** at the top to see the list. The **Project Files** panel beside a chat shows the same list.

To add a folder, choose **Connect a folder** on the Files page, then **On this computer** or **From connected storage**. The assistant can read and edit files in the folders on this computer that you connect. They also appear under **Settings > Permissions > Authorized folders**. A folder you allow only when the assistant asks during a chat stays a permission: it is not added to the project's folders.

To remove a folder, right-click it or open its **…** menu and choose **Remove from project**. The folder and its files stay where they are, and the assistant loses its project access to them. In a shared project, the owner removes a shared folder or a storage link for everyone: LegalWork asks **Remove for everyone?** first. A colleague removes it only on their computer: there it shows as **Removed on this computer** with **Connect**, which brings it back. A folder that shows **Not available** is missing or on a drive that is not connected. Reconnect the drive or check the folder.

Further folders on this computer stay with your copy of the project. Sharing the project does not send them or their files to colleagues. Folders on a network drive or in a cloud folder are the exception: see the next section.

## Projects on a network drive or in a cloud folder

A network drive (for example **T:** on Windows or a server volume in Finder) and a cloud service's sync app (Google Drive, OneDrive, SharePoint, Dropbox, Tresorit including Tresorit Drive, and similar) already give every colleague who has them the same files. So when the project folder, or a further connected folder, is in one of them, sharing the project sends no files from it. LegalWork shares only where the folder is:

- on a network drive: the server, the shared drive and the path inside it. The drive letter or volume name does not matter.
- in a cloud folder: the service and the path inside it, such as **Google Drive › Shared drives/Mandate/Acme**. The name of your own sync folder, which usually contains your account, is not shared.

**What is shared** shows that these files are not uploaded. Documents, notes and recordings stay in the folder, and the drive or the cloud service brings them to your colleagues. Tabular Reviews, tasks, calendars and project details are still shared.

**Whoever can open the folder gets the project.** When such a project is shared with **Everyone in your firm**, it comes to a colleague only once their computer can open its folder: on the network drive, in a SharePoint library or in a Google shared drive. Until then the project doesn't show for them. LegalWork looks again at every sync, so when someone is given access on the drive, the project arrives. A project made with **New project** in such a folder on the **Files** page is shared this way by itself. Its tasks, reviews and details are kept on the firm's service for the whole firm; LegalWork shows them only to colleagues whose computer opens the folder.

When the project arrives on a colleague's computer:

- If their computer has the folder at a place that is the same for everyone (a network share, a SharePoint library or a Google shared drive), LegalWork makes their copy directly on that folder. Nothing else is needed.
- Otherwise, for example while the drive is not connected or for a folder in a personal area such as **My Drive**, Home shows **Use the shared project folder**, and **Files** lists the folder as **Shared project folder**:
  - If LegalWork found the folder on their computer, select **Use this folder**.
  - If not, connect the network drive or sync the cloud folder, or select **Choose folder** and pick it. LegalWork checks that it is the same folder and tells you which one to choose if it is not.
- The shared folder then becomes the project folder on their computer, and the assistant works on the same files as you. This works while the copy's own folder is still empty. If they already saved files there, the shared folder is connected beside it instead.

Further shared folders connect by themselves, beside the project folder, as soon as LegalWork finds them on a colleague's computer. A message names the folder, and in **Files** it shows **Connected automatically** when you point at it. A folder that is not on their computer yet shows on Home as **Connect "…" on this computer**: connect the drive or sync the folder, or select **Choose folder**. If your firm requires approval for changes, select **Connect** for a found folder.

A shared folder belongs to the drive or the cloud service: when a colleague leaves the project or loses access, LegalWork never deletes it or its files. When the owner removes a further shared folder from the project, it leaves the project for everyone. When a member removes it, it is removed only on their computer and is not connected there by itself again. **Files** keeps it with **Connect**.

## Linked folders

Use **Linked folders** on Home to add or remove references to connected storage. Linking grants access only through the existing connector and its permissions. It does not copy the whole source, create a connection for another person or grant them provider access. Removing the link leaves the source folder intact. In a shared project, the owner removes a link for everyone. A colleague removes it only on their computer, where **Files** keeps it with **Connect**. A disconnected service or moved folder can make a saved link unavailable.

## Share with colleagues

1. Select **Share** beside the project name on Home.
2. Add named colleagues or **Everyone in your firm**. The latter also covers people who join the firm later.
3. Expand **What is shared** and review the switches for documents/folders, reviews, notes, tasks, calendars, recordings and project details.
4. Save and check the displayed sharing/sync status. Colleagues with access receive a local project copy through the firm's service when supported.

A project in Legal storage is a folder there and is shared like one: **Share** opens the same window as **Share…** on a folder, with **Everyone in your firm**, colleagues with a role (**Can view**, **Can edit**, **Can manage**) and **Access from folders above**. A project in a shared folder is shared with everyone who has that folder. A project in Legal storage is synced with your firm as soon as it is there, but it is yours alone until someone else has access; only then does it show the shared mark.

Everything shared is in Legal storage. For a project in **Local projects**, **Where it goes** shows Legal storage: open the folder the project should go into, then select **Share**. LegalWork first moves the project's files into a new folder with the project's name there; its chats, notes and settings stay with it. A project already shared from Local projects shows the same box with **Move to Legal storage**.

Only the owner changes the audience and sharing scope. Members can edit shared project content and can **Leave project**. Sharing Tabular Reviews includes their referenced documents even if general document sharing is off; calendar attachments have a similar exception. Chats are shared separately and do not sync merely because their project is shared.

To stop sharing, the owner removes every person and the whole-firm audience, then saves. Read the confirmation: the owner's local project remains, while members lose the shared copy subject to the app's handling of unsent edits and pre-existing folders. Leaving a project is different from deleting source documents in connected storage.

Removing a downloaded shared copy removes its LegalWork-created document folder and local project data. A folder you connected yourself remains yours. If the downloaded document folder is unavailable, reconnect it and retry removal; LegalWork keeps the project while cleanup is pending.

## Offline work and conflicting changes

For projects in cloud-synced folders, LegalWork requests **Keep Downloaded** for the hidden `.opencode` and `.legalwork` folders when the storage client supports it. These contain project configuration, project details and custom capability files. The request covers existing files; new files inherit the folder's offline setting. Documents outside these two folders keep their current storage settings. Files still sync between devices, and the initial download or updates from another device can take time.

If project setup still waits for cloud files, open the project's folder in Finder or File Explorer and check both folders in the storage client's menu. On Mac, press **Command–Shift–.** to show hidden folders, then choose **Keep Downloaded**, **Always keep on this device**, or the provider's offline action. On Windows, right-click each folder and choose **Always keep on this device** where offered. Google Drive uses **Offline access > Available offline**. The storage client must be connected, and the computer needs enough disk space. Older clients and streaming drives may require this manual step.

Offline edits remain pending until the service accepts them. A missing folder pauses sync instead of treating all its documents as deleted. Sync errors or an older firm service can leave changes pending; inspect the Home banner rather than assuming sharing succeeded.

If two people change the same file at about the same time, the version that reaches the firm first keeps the file name on every computer. The other version is not lost: it stays beside it as a copy named after its author and the time, for example `Klage (Anna Muster, 2026-12-05 14.30).docx`. Text notes (`.md`, `.txt`) changed in different places are merged instead, without a copy. When edits overlap, use the offered **Keep both**, **Use the other version** or **Keep mine** choice after comparing them. Keep both preserves a separate copy. A pending sign-out or access-loss decision can ask how to preserve unsent work. Resolve it before assuming that signing out has backed up those changes.

Related: [Chats](workspaces-chats.md), [Files](files-documents.md), [Calendar](calendar.md), [Tabular Review](reviews.md).
