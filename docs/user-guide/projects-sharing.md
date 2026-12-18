# Projects and sharing

Open in LegalWork: [Projects](legalwork://app/projects).

A project is the working context for a matter or other body of work: its details, notes, tasks, reviews, calendar and chats, and the folders it works with. Use the visible project navigation to choose the available surface.

A project is not a folder. It is connected to one or more folders: in **LegalStorage** (your firm's folders), in connected storage such as SharePoint or Google Drive, or on this computer. The first folder is the project's **main folder**: the assistant saves new files there. The assistant looks in the project's folders first; it can also use the storage under **File integrations** in Memory Drive when you ask or the project's folders don't have what it needs. The project's name and the folders' names are independent, so renaming one does not rename the other.

## Create and set up a project

Choose **+** beside **Projects**, type the **Project name** at the top of the dialog and choose **Create project**. The name alone is enough unless your firm requires a matter. To add details, click the **Matter**, **Client** or **Folders** field below the name and type. Each field's suggestions open in a list right below it.

Press **Enter** in a search field to choose the first suggestion, including **Create** when it appears first. Use **↑** or **↓** to highlight a different suggestion. Press **⌘Enter** on Mac or **Ctrl+Enter** on Windows or Linux to create the project immediately with your current selections. With focus on the dialog background, **Enter** also creates the project.

As you type the name, the first suggestion is the name exactly as you typed it: press **Enter** to keep it. Matching matters follow, then clients and folders. If a matter, client or folder has exactly the name you typed, it comes first instead. The icon identifies the type of result. Client names, file numbers and folder locations help distinguish similar matches. Choose **Connect** on a result. Connecting the first matter from these suggestions fills in the project name. Adding more matters keeps that name. If the matter already has a project, the suggested name ends in **– Project 2**, and so on. You can edit the name. Connecting a client or folder leaves the name you typed in place.

### Create a matter or client along the way

Click **Matter** to search without changing the project name you entered. To start a new matter, choose **Create** beside the suggested name or type a different name and choose **Create**. Fill in any extra fields your firm requires. Choose **+** in the field to connect or create more matters.

In **Client**, search for a client and choose **Connect**, or enter a new name and choose **Create**. You can link clients directly to the project without a matter.

- Clients from all selected matters appear automatically. Choose **+** in the **Client** field to include more clients.
- Use **×** beside any matter or client to remove it from this project. Removing a client leaves the matter’s own client links intact.
- The first client you add yourself also links to each selected matter without a client. Clients brought in automatically from another matter stay with their original matter. Additional clients link only to the project.

Only selected suggestions count. **Create project** saves your choices. If a later step fails, retry in the same dialog to reuse records or folders already saved. Closing the dialog discards unsaved changes.

### Choose project folders

Folders from your selected matters appear in **Folders**. Shared folders appear once and private links stay private. Use **×** to leave a folder out of this project. The original folder and its matter link stay intact. **Restore matter folders** brings back omitted links. If folders fail to load, retry or choose **Continue without matter folders**.

When a selected matter has no folder yet, a greyed-out suggestion appears inside the **Folders** field, for example **Lease** with a **Create** button. Point at it to see the full path, such as **New folder · LegalStorage / ABC GmbH / Lease**. It follows your firm's [filing settings](back-office.md#configure-folder-creation). Nothing is created until you choose **Create**: the folder then joins the field marked **New**, and LegalWork creates it when you choose **Create project**. To change its name or location first, click the suggested folder. If a folder of that name exists already, the suggestion has **Add** instead; choose it to use the folder.

If no folder can be suggested, the line says why. **Add a client to get a folder suggestion** means your firm files matter folders under the client: add a client in **Client**, or pick a folder yourself in **Folders**. If the location can't be checked, the reason shows with **Choose location** and **Retry**. For a matter with several clients, choose the **Filing client** first.

To add folders, click **Find or add a folder…** (or **+** once the field shows a folder) in the **Folders** field, or type a folder or storage name. Each chosen folder shows by name; point at it to see where it is. A list opens right below the field. You can also choose a suggested client folder here.

- Select a storage location, such as **LegalStorage** or **Nextcloud**. Click a folder name or its arrow to see subfolders and use the path at the top to go back. Click **✓** beside a folder to add it, or open it and choose **Use this folder**. **This computer** opens your computer's folder chooser.
- Type at least two characters to search unopened folders. Search checks a limited number of folders at a time. Choose **Show more** to continue or open a location to narrow the search.
- In a writable location, choose **New folder**, enter the name and select **Use this location**. If the folder exists, select **Choose folder** to use it. To put new folders inside it, select **Open** instead, add the next folder the same way and finish with **Use this location** or **Use this folder**. New folders show **New** and are created with the project. Escape closes the list and discards any unconfirmed path edit.

The first folder is the main folder, where new files go. With two or more folders it is marked **Main**. To change it, click another folder and select **Make main**. If you leave the list empty, LegalWork uses a private folder on this computer.

LegalWork keeps its engine files and project state in its own local application-data folder. Your documents stay in the folders you chose. Downloads, saved recordings and exported images go to the main folder; temporary processing files stay in local project storage.

Upgrading moves the existing `.opencode` and `.legalwork` folders, including saved project data, attachments and wiki references. Saved chats keep their identities. Wait for migration to finish before running a chat or scheduled task. If you remove a local project from the project list and later add the same document folder, LegalWork reconnects its retained local project data. A disconnected document drive still needs to be reconnected to open or save the documents on it.

During migration, the startup screen shows the current stage and project, with actual file, byte or chat counts. The progress bar measures the current stage; it is not an estimate of time remaining. While LegalWork is still finding the total, the bar shows activity and the amount already processed. Keep LegalWork open until migration finishes. If migration reports an error, restart LegalWork to resume; do not delete its data or recovery copies. An unavailable document folder remains pending until it is reconnected.

In **Project details** (the icon at the top of the project's right edge), choose **⋯ > Edit project**. The project's record opens in Back Office, in a tab of its own. Click **Not set** beside a record field or click a linked record’s name to open its dropdown. Search for a record or choose **Create** to add one. A single selection saves immediately. For a field that allows several records, each click saves the link and leaves the picker open. A project can link several matters, and a matter can belong to several projects.

Below the fields, **From the linked matters** shows each linked matter with its file number and clients. These belong to the matter: click the matter's or a client's name to open and change it in Back Office.

Every project is also a record in **Back Office > More > Projects**. Fields your firm adds to the Projects type under **Data model** appear in **Edit project** of every project, where you fill them in as usual. A matter or client linked to the project in Back Office appears there too. See [Back Office](back-office.md#projects-in-back-office).

In **Project details**, choose **⋯ > Customize fields** to change a project's fields: rename one, change its **Field type**, edit a selection field's comma-separated options or remove a field. To add a field, add it to the **Projects** type in Back Office **Data model**: every project then has it, and you enter its values in **Edit project** (see [Back Office](back-office.md#projects-in-back-office)).

In **Customize fields**, a record field's optional **Selection settings** hold single/multiple cardinality and selection rules. Its name applies only in this project: a People field called Witnesses still selects People records. Choose the witnesses in **Edit project**. A matter you create there starts with the project's name unless you searched for another. Click a linked name to change the selection or its arrow to open the record in Back Office. Each × removes only that link, leaving the record and other links intact. Unavailable records are marked without showing copied names. Links from another directory cannot silently be reassigned to the current one.

Project edits keep the starting version while an editor is open. If another window changes the project, saving keeps your draft and reports the conflict instead of overwriting newer data. **Load latest fields** (or **Load latest value** for an inline value) replaces the draft with current data so you can edit again. Cancel leaves the saved project unchanged.


Linking a matter already makes its clients available. Use the direct Client field for a separate project assignment.

On **Projects**, use **Filter** to choose a metadata field. Record fields offer the records your listed projects name, searchable by name, with **Is**, **Is not**, **Is empty** and **Is not empty**. Several selected records match any of the selected choices. Saved filters follow record identities, so renaming a client does not break them. Only records available in the current directory are offered.

### Filter a record field's choices

Open **Project details** (the icon at the top of the project's right edge) **> ⋯ > Customize fields** and choose a Back Office object as a field's type. Under **Selection rules**, choose **Add rule**. Each row reads from **Field** to **Condition** to **Value**, for example, Organisation type | is | Court or Public authority. The value button opens the searchable picker. With several rules, choose **All rules** or **Any rule** after **A record must match**. The count below previews how many current records will be available in the project picker; it does not select or assign any records. The value picker uses the current model options, including user-created types and custom objects. Search and edit choices without losing your position in the field editor. Remove all conditions to allow all accessible records. Save the rules, then choose the records in **Edit project**.

Responsible and project-owner fields that earlier versions added require Active people with one of the initial team-member types. A new person of an allowed type becomes selectable automatically. After adding another team type, add it to the field's Type filter or remove that restriction as appropriate. Court / authority accepts organisations typed Court or Public authority. A responsible-partner field can target People with Type Partner and Active Yes. Choose multiple records for a matter-team field.

Filters constrain new selections. If someone later becomes inactive, changes type, or falls outside a changed filter, their existing assignment stays attached and can be opened or removed. Removing a selection and saving means adding it back requires matching the current filter. The assistant's eligible-record search and metadata writes use the same rules. Filters are saved with the field definition and travel with project metadata sync. Project-list filters remain available to find projects by their selected records.

## Use the project pages

| Page or section | How to use it |
| --- | --- |
| Project details | The icon at the top of the project's right edge. See the project's linked matters and clients, who has it, its next deadline and its instructions, change its permissions and open its **⋯** menu. |
| Folders & files | Opens **Project Files** in the right sidebar: browse every folder connected to the project, connect more folders and open supported editors. Linked storage keeps its own connection and save rules. |
| Chats | Find and reopen this project's conversations, including archived chats. |
| Tasks | Track and assign work belonging to the project; open a task to change its status or attach a result. |
| Calendar | Review dates and supporting deadline records. |
| Tabular Review | Create or reopen a saved document-comparison table. |
| Dashboards | Open saved live dashboards or snapshot reports. |
| Back Office tab | Choose **+ > Back Office** in the workspace tab bar to use the directory in a workspace tab. |

Choose **+** in the workspace tab bar to open something in the project. **New Chat** starts a chat in a tab of its own. Below it come your pinned entries, at first **Browser**, **Back Office** and **Tabular Review**. **More** holds everything else: **Folders & files**, **Calendar**, **Tasks**, **Notes**, **Recordings**, **Dashboards** and, if you use wikis, **Wiki page…**. **Your apps** holds your own apps and your firm's, with the **App Store** at the end to add more. Choose an entry to open it. A tab that is open already is selected instead. A project with no open tab, also after you close the last one, shows a chat box. Type your message and send it: the chat then opens in a tab.

Every entry has a pin. Choose it to put the entry at the top of **+**, below **New Chat**, in every project. Choose the filled pin to move the entry back to **More** or **Your apps**.

- Choose **+ > More > Calendar** to see the project calendar or **+ > More > Tasks** to review work.
- Choose **+ > More > Folders & files** to browse the connected folders in the **Project Files** sidebar on the right. A file you choose there opens in a tab.
- Choose **+ > Tabular Review** to reopen a review. To start one directly, choose **Project details > ⋯ > New Tabular Review**, enter a name and choose **Create review**. See [Tabular Review](reviews.md#create-and-run-a-review).
- Choose **+ > More > Notes** or **+ > More > Recordings** to browse saved work. Select a note or recording to open it.

Choose **Project details** (the icon at the top of the project's right edge, above **Project Files**) to see the project in the right sidebar. You can also right-click the project in the sidebar and choose **Project overview**. Below the project's name, the sidebar shows:

- **Back Office**: the project's matters and clients. Choose the arrow icon beside **Back Office** to open the project's own record in Back Office in a new tab. Select a matter or client to open it in Back Office, full screen in a tab named after the record. Choose the list name at the top left of the record, such as **‹ Matters**, to see the list in that tab.
- **Permissions**: who has the project. The owner comes first, then **Everyone in your firm** or each colleague with their role, such as **Can edit**. **Only you** means nobody else has it. Choose **Change permissions** to share the project or change who has it.
- **Next deadline**: the next deadline in the coming 90 days. Select it to open it.
- **Personalization**: choose **Instructions for this project** to review the project's instructions. When you ask the assistant to change them, it saves the update directly. Clearing the project instructions restores the global defaults.

What you open here, such as **Change permissions**, **Instructions for this project**, the next deadline or an item of the **⋯** menu, opens in the same sidebar. Choose **Back** to return to the project details.

Use the pin beside the project's name to keep the project in the sidebar. If a sync warning appears at the top, select it to inspect the affected items and the available actions.

Choose **⋯ > Edit project** to open the project's record in Back Office, where you rename the project or change its linked records and field values. Choose **⋯ > Scheduled tasks** and select a task to open its schedule and run history in **Scheduled**. The **⋯** menu also has **Customize fields**, **Billing settings**, **New Tabular Review**, **Add note**, **New task** and **Record**.

Open **+ > More > Notes** to see saved project notes, including ones created by the assistant. The list refreshes after a note is added. Notes provide reusable project context. A new chat does not automatically treat details from earlier chats as established facts.

## Project folders

Choose **Project Files** (the folder icon at the right edge of the project), or **+ > More > Folders & files** in the workspace tab bar, to see **Folders** in the right sidebar: every folder connected to the project, main folder first. Each row shows the folder's name and where it is: **LegalStorage** with the folders above it, the connected storage with its logo (such as Google Drive's), the sync folder or network drive with its logo and the folders above it (for example **Nextcloud › Mandate**), or **Only on this computer** and the folders above it for any other folder on this computer. The main folder is marked **Main** when the project has more than one folder. It opens on this list, also with only one folder; choose a folder to open it, and **Folders** at the top to go back.

Select a folder to browse its files. If the list can't be loaded, choose **Try again**. A folder in connected storage, such as SharePoint or Google Drive, stays there: it is not copied to this computer, and the assistant reads and saves its files through the connection. A row can also show what is happening with the folder:

| Mark | Meaning |
| --- | --- |
| **Syncing…** | LegalWork is bringing the folder's files to this computer or sending your changes. |
| **Copying into LegalStorage…** | The folder is being copied into LegalStorage. |
| **No access** | You cannot open this LegalStorage folder; ask whoever manages it to share it with you. |
| **Not set up here** | The folder is in connected storage that isn't set up on this computer. The line below names it, for example Google Drive. Open the folder's **…** menu and choose **Connect Google Drive** to set it up under **Settings > Integrations > Files & storage**. For a colleague's folder, an admin shares that storage with **Share with team**, and you sign in with your own account. |
| **Other account** | The folder is in another Google Drive or Microsoft account than the one connected on this computer, such as a colleague's own. Only that account opens it, or a team connection an admin shares with **Share with team**. |
| **Folder missing** | The folder was moved, renamed or deleted, or its drive is not connected. If you moved or renamed a folder of your own, choose **Choose folder…** below it and pick where it is now; the connection stays the same for everyone you share the project with, and shows the folder's new name. |
| **Not connected** | Where the folder is can't be reached right now. Your changes are sent when you are back online. |
| **View only** | You can read this LegalStorage folder but not change it, so the assistant only reads it too. |

The assistant works with the files of every connected folder. A folder in LegalStorage is kept in sync on this computer while a project connects it, so the assistant can read it and your changes go back to LegalStorage. A folder in connected storage, such as SharePoint or Google Drive, stays online: the assistant reads it through the connection, works on a copy in the project, and saves the result back into that folder. To have its files on this computer, install the service's own sync app and connect the synced folder instead.

To add a folder, choose **Add folder** (the folder with a plus at the top of the sidebar, also while a folder is open) and pick one in **Choose a folder**, as when creating a project. The sidebar then shows **Folders** with the new folder.

Open a folder's **…** menu (or right-click it) for more:

- **Open in Files**, for a LegalStorage folder, opens it on the **Files** page, with its versions, trash and sharing.
- **Open in Finder** (on Windows **Open in Explorer**), for a folder on this computer or in LegalStorage, opens it (or its synced copy) on this computer.
- **Make main folder** makes it the project's main folder. New files go there from now on.
- **Copy into LegalStorage…**, for a folder only on this computer. See below.
- **Remove from project** asks **Remove “…” from the project?** first. The folder and its files stay where they are; the assistant stops working with them in this project. A project keeps at least one folder.

To open the main folder from the sidebar, open the project's **…** menu and choose **Reveal in Finder** (on Windows **Reveal in Explorer**). The item is missing when the main folder is in LegalStorage (use **Open in Files**) or only online.

### A folder shows Sync problem or deletions waiting

**Sync problem** means LegalWork could not bring a LegalStorage folder up to date on this computer. The reason shows below the folder's name; point at the mark to see it too. LegalWork tries again by itself. If it stays, check your connection or whether you still have access to the folder.

**3 deletions waiting** (with the number of files) means files you deleted in the folder on this computer are still in LegalStorage. LegalWork does not delete them there without asking. Choose **Allow** and confirm **Delete … from “…” in LegalStorage?** to delete them there too. They go to Trash in LegalStorage, where they can be restored. Until you allow it, the files stay in LegalStorage for everyone.

### Copy a folder into LegalStorage

A folder only on this computer stays here. To share its files, copy it into LegalStorage. LegalStorage, recognized sync folders, network drives and storage connections provided by your firm can share a link with the project. A personal storage connection stays private. See [Share with colleagues](#share-with-colleagues).

To copy a folder:

1. In **Folders**, open the folder's **…** menu and choose **Copy into LegalStorage…**. The Share dialog offers the same button below the list of what is shared, beside **“…” is only on this computer, so it isn't shared.**
2. Under **Where in LegalStorage**, open the folder the copy should go into: the top of LegalStorage, or a folder you can add to. A folder you can only view takes no copy. To put it in a new folder, choose **New folder**, type its name and choose **Create**: the new folder opens.
3. Check **Name of the new folder**. It starts with the folder's own name.
4. Choose **Copy**.

The folder shows **Copying into LegalStorage…** right away and until all its files are uploaded; hidden and temporary files are left out. Then the project works with the new LegalStorage folder in its place, and **“…” is now in LegalStorage** confirms it. Copying keeps the link's current sharing setting. To share the new link, open **Share > What is shared > Folder connections**, turn it on and save. The original folder stays as it is. If copying stops, choose **Copy into LegalStorage…** again: files already copied are skipped.

### Projects made before folders

Projects created with an earlier version of LegalWork, which you haven't shared with your firm, move to folders by themselves when LegalWork starts. No file moves: the project folder becomes the main folder, and further connected folders, **Linked folders** and folders colleagues shared become folders of the project. Its notes become the project's notes; from a folder you chose, they are copied, so the folder keeps them too. Like a new project, it is then kept at your firm too, visible only to you until you share it. If its folder can't be reached when LegalWork starts, it moves at a later start.

Projects you share with your firm, and projects with an `AGENTS.md` in their project folder, keep their project folder and work as before until your firm's older projects are moved. Their **Project folders** list shows the project folder as **Main project folder**, followed by further folders you connected. If LegalWork can't tell what kind of project it is, the list says so with **Try again** instead.

When your firm's older projects are moved, LegalWork switches each of them over at its next sync. Everyone who has such a project should use the latest LegalWork first: an older version can't sync the notes and Tabular Reviews of a moved project.

- The project's documents are copied to **Projects** in its owner's LegalStorage, in a folder named after the project and shared as the project is. If the owner already has a folder of that name there, the new one gets a number, such as **Akte Meier (2)**. A project whose main folder is on a firm drive keeps that folder as its main folder.
- Its notes and Tabular Reviews stay the project's notes and reviews, now kept in Back Office. Instructions in an `AGENTS.md` file in the project folder are added to the project's instructions if they fit.
- The project's old folder stays connected on each computer as a folder that is **Only on this computer**, and nothing in it is deleted.

## Projects on a network drive or in a cloud folder

This section applies to projects made before folders. A network drive (for example **T:** on Windows or a server volume in Finder) and a cloud service's sync app (Google Drive, OneDrive, SharePoint, Dropbox, Tresorit including Tresorit Drive, and similar) already give every colleague who has them the same files. So when the project folder, or a further connected folder, is in one of them, sharing the project sends no files from it. LegalWork shares only where the folder is:

- on a network drive: the server, the shared drive and the path inside it. The drive letter or volume name does not matter.
- in a cloud folder: the service and the path inside it, such as **Google Drive › Shared drives/Mandate/Acme**. The name of your own sync folder, which usually contains your account, is not shared.

**What is shared** shows that these files are not uploaded. Documents, notes and recordings stay in the folder, and the drive or the cloud service brings them to your colleagues. Tabular Reviews, tasks, calendars and project details are still shared.

**Whoever can open the folder gets the project.** When such a project is shared with **Everyone in your firm**, it comes to a colleague only once their computer can open its folder: on the network drive, in a SharePoint library or in a Google shared drive. Until then the project doesn't show for them. LegalWork looks again at every sync, so when someone is given access on the drive, the project arrives.

When the project arrives on a colleague's computer:

- If their computer has the folder at a place that is the same for everyone (a network share, a SharePoint library or a Google shared drive), LegalWork makes their copy directly on that folder. Nothing else is needed.
- Otherwise, for example while the drive is not connected or for a folder in a personal area such as **My Drive**, Home shows **Use the shared project folder**, and **Files** lists the folder as **Shared project folder**:
  - If LegalWork found the folder on their computer, select **Use this folder**.
  - If not, connect the network drive or sync the cloud folder, or select **Choose folder** and pick it. LegalWork checks that it is the same folder and tells you which one to choose if it is not.
- The shared folder then becomes the project folder on their computer, and the assistant works on the same files as you. This works while the copy's own folder is still empty. If they already saved files there, the shared folder is connected beside it instead.

Further shared folders connect by themselves, beside the project folder, as soon as LegalWork finds them on a colleague's computer. A message names the folder, and in **Files** it shows **Connected automatically** when you point at it. A folder that is not on their computer yet shows on Home as **Connect "…" on this computer**: connect the drive or sync the folder, or select **Choose folder**. If your firm requires approval for changes, select **Connect** for a found folder.

A shared folder belongs to the drive or the cloud service: when a colleague leaves the project or loses access, LegalWork never deletes it or its files. When the owner removes a further shared folder from the project, it leaves the project for everyone. When a member removes it, it is removed only on their computer and is not connected there by itself again. **Files** keeps it with **Connect**.

## Linked folders

In projects made before folders, use **Linked folders** on Home to add or remove references to connected storage. Linking grants access only through the existing connector and its permissions. It does not copy the whole source, create a connection for another person or grant them provider access. Removing the link leaves the source folder intact. In a shared project, the owner removes a link for everyone. A colleague removes it only on their computer, where **Files** keeps it with **Connect**. A disconnected service or moved folder can make a saved link unavailable.

## Share with colleagues

1. Choose **Change permissions** under **Permissions** in **Project details**, or choose **Share project** in the project's **…** menu in the sidebar.
2. Choose **Add people** and add named colleagues or **Everyone in your firm**. The latter also covers people who join the firm later. Each has a role: **Can view**, **Can edit** or **Can manage**; open it to change it or choose **Remove**. With **Also the people of its matters**, everyone who sees one of the project's matters gets the project too; they are listed below with the matter they come from. This is the same as **Share** on any Back Office record (see [Who sees what](back-office.md#who-sees-what)).
3. Under **What is shared > Folder connections**, review which links the project's members will see. Shareable connections start on unless they came from a private matter link. Existing switches keep their settings. If there are no folders, choose **Link or create folder…** to add one. Turn off a switch before saving to keep the link private. Colleagues get a link and still need permission to open the folder in its storage. Turning a link off keeps it private on your own computers. A colleague who turns one of the project's folders off keeps it only on their own computer; for everyone else it stays shared. Click **ⓘ** beside **Folder connections** to read what colleagues get. Under **Project content**, check the summary, such as **All project content**, or expand it to choose whether Tabular Reviews, notes, recordings, the calendar, tasks and project details go with the project. With **Notes** or **Tabular Reviews** off, each note or review stays with the person who wrote it, on all their computers; colleagues don't get it.
4. Select **Share** (or **Save**) and check the displayed sharing/sync status. Colleagues with access receive the project on their computers through the firm's service.

A folder labeled **Only on this computer** has no switch. Choose **Copy into LegalStorage…** to make its files available there (see [Copy a folder into LegalStorage](#copy-a-folder-into-legalstorage)). The copy keeps the original link’s sharing setting. Turn on the LegalStorage connection and save to share the link.

A folder in a sync folder or on a network drive, such as Nextcloud, OneDrive, Tresorit or a server volume, is a folder connection too. LegalWork shares only where the folder is, never its files: the service and the path inside it, or the server, the shared drive and the path. On a colleague's computer the project opens the same folder in their own sync folder or on their own drive, in the same service only. LegalWork opens it by itself only when it is surely that folder: on the same server share, in a SharePoint library or a Google shared drive (whatever language their Google Drive uses), or when the folder carries LegalWork's marker. When you share such a folder, LegalWork puts a small hidden file, `.legalwork-folder.json`, into it; the sync app or drive carries it to your colleagues, so their computers recognize the folder wherever it is and under any name. Leave it in place. Some sync apps don't sync hidden files, such as Box Drive and Synology Drive, and a folder you can only read gets no marker; the folder is then found by where it is.

If their computer doesn't have it, the folder shows **Folder missing** in **Folders**, with what to do below it. If LegalWork finds a folder that may be it, for example one of the same name in their own My Drive or at the top of their Nextcloud, where a folder shared on its own lands, it shows **This may be it: …** with **Use this folder**. Otherwise they sync the folder or connect the drive, or choose **Choose folder…** and pick it. LegalWork checks that it is the same folder, by where it is or by its marker, and the choice stays on their computer. A folder in connected storage, such as SharePoint or Google Drive, is shared the same way through each colleague's own connection.

**Recordings** is off at first, because recordings of meetings are often sensitive. Turned on, each finished recording linked to the project goes with the project through your firm's service, with its audio, transcript, summary and title. It doesn't go into any folder, so it doesn't matter where the main folder is. A recording still running or being worked on goes once it is finished. On a colleague's computer it appears under **Recordings** on the project's Home, marked **From** and the name of whoever shared it. Renaming it, correcting its transcript or a new summary reaches everyone. Removing a recording from a shared project asks first: if the project shares its recordings, everyone you share it with loses it too. Your own recording stays in your **Recordings**; a colleague's copy goes from their computer.

LegalWork can't see who may open a folder outside LegalStorage. Such an included folder shows an **ⓘ** beside its name, under **Folder connections** and in **Folders**: click it to read **LegalWork can't see who can open this folder. Make sure everyone you share the project with has access to it.** Give your colleagues access in Nextcloud, OneDrive, SharePoint or on the drive itself.

Sharing a project does not change who can open its LegalStorage folders: LegalStorage keeps each folder's own sharing. When someone you choose can't open an included LegalStorage folder, the Share dialog always says so below **What is shared** while you choose, for example **Ben can't open “Acme”. Share the folder in LegalStorage too.** If that is still so after you save, the dialog stays open with the note. Choose **Share folder…** to open that folder's own sharing, with **Everyone in your firm**, colleagues with a role (**Can view**, **Can edit**, **Can manage**) and the access passed down from folders above. Until then, the folder shows **No access** on their computer. Only someone who can manage the folder can change its sharing.

For projects made before folders, **What is shared** has no folder connections: review the switches for documents and folders, reviews, notes, tasks, calendars, recordings and project details.

The owner, colleagues with **Can manage** and a firm administrator change who has the project. Only the owner changes **What is shared**. For everyone else the people part is read only and says who can change it. Members with **Can edit** or **Can manage** edit shared project content; with **Can view**, their changes don't reach the firm. Members can **Leave project**. Sharing Tabular Reviews includes their referenced documents even if general document sharing is off; calendar attachments have a similar exception. Chats are shared separately and do not sync merely because their project is shared.

To stop sharing, the owner removes every person and the whole-firm audience, then saves. Read the confirmation: the owner's local project remains, while members lose the shared copy subject to the app's handling of unsent edits and pre-existing folders. Leaving a project is different from deleting source documents in connected storage.

### A matter's project that isn't on this computer yet

When your firm has a project made with every new matter (see [A project with every new matter](back-office.md#a-project-with-every-new-matter)), a matter you can see may have a project that is not on your computer. Open the matter in Back Office and select the name in **Projects**. In the project's record, choose **Open project**. LegalWork sets it up in your projects folder with the matter's name and link, then opens it. Whoever opens it first creates it at the firm, owned by whoever created the matter; colleagues who open it later get the same project with the same content. Older LegalWork versions can't open it until someone has; then they are offered it like any shared project. Ask the assistant to create a project for such a matter and it points you to **Open project** instead of making a second one.

When a project follows its matters (**Also the people of its matters** in **Share**) and you link another matter in Back Office or in **Project details > ⋯ > Edit project**, LegalWork asks **Add another matter?** first, because that matter's people get the project too.

### When your firm has turned off sync

Sharing, and keeping your projects at your firm, needs your firm's sync switch on and an active subscription. Your firm's administrator sets the switch under **Policies > Sharing** on the platform. While it is off, or the subscription has ended, the Share dialog says **Your firm has turned off sync** or **Sharing needs a subscription**, and **Add people** is unavailable. Every project stays on this computer and works as before: nothing is deleted, and projects you shared earlier show **Only on this computer**, on your computer and on your colleagues'. Their copies stay too, but changes no longer travel between computers, and new projects don't reach your other computers. When sync is on again, everything waiting goes to the firm and sharing works as before.

Removing a downloaded shared copy removes its LegalWork-created document folder and local project data. A folder you connected yourself remains yours. If the downloaded document folder is unavailable, reconnect it and retry removal; LegalWork keeps the project while cleanup is pending.

## Offline work and conflicting changes

For projects in cloud-synced folders, LegalWork requests **Keep Downloaded** for the hidden `.opencode` and `.legalwork` folders when the storage client supports it. These contain project configuration, project details and custom capability files. The request covers existing files; new files inherit the folder's offline setting. Documents outside these two folders keep their current storage settings. Files still sync between devices, and the initial download or updates from another device can take time.

If project setup still waits for cloud files, open the project's folder in Finder or File Explorer and check both folders in the storage client's menu. On Mac, press **Command–Shift–.** to show hidden folders, then choose **Keep Downloaded**, **Always keep on this device**, or the provider's offline action. On Windows, right-click each folder and choose **Always keep on this device** where offered. Google Drive uses **Offline access > Available offline**. The storage client must be connected, and the computer needs enough disk space. Older clients and streaming drives may require this manual step.

In a project with folders, notes, Tabular Reviews and folder connections go to your firm on their own, a moment after you change them. A folder you connect, remove or make the main folder reaches your other computers and, when it is shared, your colleagues' too; where each computer has the folder stays on that computer. If your firm can't take a folder connection, for example a LegalStorage folder you can't open, it stays on this computer, not shared. Home counts the changes that haven't reached your firm yet and lists what doesn't sync, with why: a note larger than 10 MB, one **Not shared with you any more**, or one whose name a colleague's note already has (**A note of this name belongs to someone else. Rename it to share it.**). While you are signed out, sync is off, or your firm's server needs an update (Home says **Your firm's server needs an update to sync notes, Tabular Reviews and folder connections.**), your notes, reviews and folder connections stay on this computer and keep working; they go to the firm once it can take them. If a colleague changed the same note meanwhile, both changes are merged. A note or review moves to the sync trash only when it was deleted for everyone. Your notes and reviews also show in **Back Office > More > Notes** and **More > Tabular Reviews** (see [Back Office](back-office.md)). Before you sign out, changes waiting to be sent go first; if something can't be sent, the sign-out stops and says so.

Offline edits remain pending until the service accepts them. A missing folder pauses sync instead of treating all its documents as deleted. Sync errors or an older firm service can leave changes pending; inspect the Home banner rather than assuming sharing succeeded.

If two people change the same file at about the same time, the version that reaches the firm first keeps the file name on every computer. The other version is not lost: it stays beside it as a copy named after its author and the time, for example `Klage (Anna Muster, 2026-12-05 14.30).docx`. Text notes (`.md`, `.txt`) changed in different places are merged instead, without a copy. When edits overlap, use the offered **Keep both**, **Use the other version** or **Keep mine** choice after comparing them. Keep both preserves a separate copy. A pending sign-out or access-loss decision can ask how to preserve unsent work. Resolve it before assuming that signing out has backed up those changes.

Related: [Chats](workspaces-chats.md), [Files](files-documents.md), [Calendar](calendar.md), [Tabular Review](reviews.md).
