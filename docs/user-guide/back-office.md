# Back Office

Back Office follows the language selected under **Settings > Customization**. Shipped record names, field labels, default choices, menus and forms appear in English or German. For example, English shows **Create Matter** and **File number**, while German shows **Akte erstellen** and **Aktenzeichen**. Changing the language changes how these labels appear; it keeps saved record values, firm-defined labels and custom choices.

Open **Back Office** from the global sidebar. Choose **Matters**, **Clients** (German: **Mandanten**), **People** or **Organisations**. **Create** and **Add new** add a row immediately and open its name in the right-hand panel. Type a name and press **Enter** or click another field to save the name. For a custom model with additional required fields, fill them in to finish saving the row. Firm sync runs in the background. Large directories download in pages. Once caught up, each computer receives the records that changed. Choose **Create and select** inside a relationship field to create and link a record in one step. Click a grid cell to edit an existing record. Changes to different fields merge automatically. If two edits compete for the same field while you are editing, the panel shows both values and lets you choose which to keep. Archiving preserves edits to the record’s fields. Relation pickers connect existing records. Changes to views stay inside the current screen. Back Office follows the app’s appearance setting, including Dark, Blackout and System. Tables, menus, record panels and dialogs use the same theme.

Record identity colors, including matters and tasks, use a stable chromatic palette. Grey, white and black are not assigned as identity or status-tag colors. Neutral surfaces, text, borders and unavailable controls keep their normal appearance.

In a project workspace, choose **+ > Back Office** to open the full directory in a new tab. Repeat to keep several tables or saved views open. Each tab shows the current table name and remembers its own view. Drag tabs into separate panes to see them side by side. You can also ask the assistant to open a Back Office table or saved view there. The tabs use your existing directory and permissions.

Open **More > Tasks** or **More > Deadlines** for the same records used by Tasks and Calendar, and **More > Notes** or **More > Tabular Reviews** for your projects' notes and reviews. Open **Tasks** in the sidebar for the task list, sessions, files and workflow actions. In **Calendar**, choose **Deadlines** to open that table. Project tables show that project's records.

**Tasks** works like any other table: table, board and calendar views, filters, saved views and the record panel, including fields your firm added. Editing a task here is the same as editing it in Tasks. **Create** adds a task, and archiving moves it to the trash in Tasks. Counts, origin and intake details are filled in by Tasks and your firm, so you cannot change them here. A task's sharing follows its project or its assignee, so a task has no **Share** button. Choose **Open task** in a task's panel to open it in Tasks. Views you saved on the Tasks table before are carried over.

**Deadlines** lists the entries of your projects' calendars: deadlines and events. It works like any other table, and every member can edit it. Editing an entry here is the same as editing it in Calendar: its reminders, history and calendar subscriptions follow. Its kind, date, project, source and calculation are filled in by Calendar, so you cannot change them here. To move a calculated deadline, open it in Calendar, which asks for an override reason. New entries are added in a project's Calendar, so the table has no **Create** button. An entry is shared through its project's calendar, so it has no **Share** button. Choose **Open in calendar** in an entry's panel to open the entry in its project's Calendar. While the table is empty, **Open Calendar** takes you to the Calendar, where deadlines are added. Views you saved on the Deadlines table before are carried over.

**Notes** lists the notes of your projects with folders, with their **Title** and **Project**. **Tabular Reviews** lists their reviews with **Name**, **Status**, **Documents** (how many it reviews), **Questions** and **Project**. You see the notes and reviews you wrote and those of projects that share their notes or Tabular Reviews with you. Both tables work like any other table for searching, filtering, sorting and saved views. A note's panel shows its title, project and text, and **Last update**; a review's its name, status and counts. You cannot change these here: notes are written in their project, and Tabular Reviews are made in their project. A note too long to show here says **This note is long. Open it to read it.** Fields your firm added to notes or reviews under **Data model** can be edited here. Choose **Open note** or **Open review** in the panel to open it in its project on this computer. If the project is not on this computer, the panel says **This note's project is not on this computer.** (or **This Tabular Review's project is not on this computer.**). Notes and reviews are not created, archived or restored in Back Office, so these tables have no **Create** button; while one is empty it says **Notes you write in a project show up here.** (or **Tabular Reviews you make in a project show up here.**). They have no **Share** button: who sees them follows the project's **Notes** and **Tabular Reviews** switches (see [What is shared](projects-sharing.md#share-with-colleagues)).

On a task or deadline, use **Matters**, **Clients**, **People** and **Organisations** to link records. On a client, person or organisation, you can also open the **Tasks** or **Deadlines** field and select an item to link it. Select a checked item to unlink it. Each field appears when the corresponding type has a link to this record type in **Data model**. On a matter, manage these links from the task or deadline itself. Colleagues need access to both records to see a link. Linking deadlines requires a firm server that supports calendar entries.

Matters use a briefcase icon, Clients a group, People a person and Organisations a building. The same symbols identify these record types in Project Home, project filters, field configuration and creation dialogs. Custom record types use a database icon.

Background updates keep an open field's draft and the version you started editing. If saving fails, the input stays available; correct an invalid value or retry after a connection error. Background sync merges independent changes. If two people enter different values for the same text field, choose which value to keep. Changes to a saved view also check the settings you started from. Updates to different view settings merge automatically. If the same setting changed twice, choose which edit to keep.

For a project metadata reference, click a selected name to change the selection. The small arrow beside it opens that record. Searchable pickers show plain option names and a checkmark beside selected rows. A picker first lists some records and searches all of them as you type; records you may not open show as **Restricted**. For fields that allow several values, click a row to add or remove it. Each click saves immediately and the picker stays open.

If a related record is missing, choose **Create [record type]** at the bottom of its picker. This works in table cells, record panels, other views, project metadata and record-based project filters, including custom objects. Your search text supplies the starting name. Pickers use a short form so you can create a related record and return to your selection. Matter forms initially show Name, Clients and File number; **More details** reveals the remaining fields. File number is the existing Back Office field, not a separate project field. Your firm can change the short form as described below. Required fields and fields constrained by selection rules always remain visible. Relation choices support search, arrow keys and Enter and update the draft immediately. Matter searches also match clients and file numbers, with recently selected matters first. You can create another related person or organisation from inside this form without losing the parent draft. Choose **Create and select**, or press **⌘Enter** on macOS (**Ctrl+Enter** elsewhere), to save the record being created. Plain Enter in its name does not create it. The new record appears first and selected in the picker. **Create and select** also keeps existing choices in a multi-record field. Existing records are linked or unlinked as you click. Your selection stays in place while the firm directory syncs.

In **Create project**, choose a template below the project name. The **Legal Matter** template offers **Link Matter**. Select an existing matter or create one in the picker; a linked matter shows its clients beside it. To name a client without a matter, open **Project details** and set **Client**. See [Projects and sharing](projects-sharing.md) to configure these buttons.

**Back to selection**, **Cancel** and Escape return without saving the current draft. Records you already created in a nested form remain in Back Office if you later cancel the parent or its assignment. Record creation does not create a project assignment until you select/apply it. In a project-list filter it changes the filter choices, not any project's metadata. Configure eligible records under **Selection rules** using the labelled **Field**, **Condition** and **Value** controls. The matching count previews the choices available on Project Home. A filtered metadata field offers allowed select options and supplies unambiguous filter defaults; you must choose between several allowed types. The new record must satisfy all applicable filters. Creation follows your current permissions and is not offered for hidden internal tables or inaccessible object types. A changed directory or validation error keeps the existing selection.

Clients link directly to a person or an organisation. There is no separate Client type to keep in sync with those links.

### Projects in Back Office

Every project is a record of the **Projects** type. Open **More > Projects** to see them in a table, sort, filter and edit their fields like other records. Changing a field there changes the project. Projects are created only on the **Projects** page with **Create project**, and leave the table only with their project. So the Projects table has no **Create** button, no **Add new** row and no **Archive**; while it is empty it says **Projects you create on the Projects page with Create project show up here.**

Open a project's record to see its fields. **Open project** takes you to its Project Home. If the project is not on this computer and you may edit it, **Open project** sets it up on this computer first, in your projects folder, and opens it. Otherwise the panel says **This project is not on this computer.**

A project can link to several matters and clients. To link an existing project from a matter or client, click the empty space in **Projects**, search for the project and select it. Select a checked project to unlink it. This updates **Matters** or **Clients** on that project. If the project shares access with the people of its matters, review the confirmation before adding a matter.

Select a project name to open the project. If it is unavailable on this computer, its Back Office record opens instead. Choose **Open project** there to set it up if you have permission. To see the project's work, open **Tasks** or **Calendar** in the project. The matter panel shows the project links only.

If the matter or client says **On this computer**, use the same **Projects** field. Projects marked **On this computer** update locally. When you select a firm project, only you see the link on this computer until the firm receives the matter or client. You can uncheck the project before then to cancel the link. If the project's sharing settings or your permissions change, you may need to select it again after sync.

Linking a project does not share the local record. To share unassigned records, open **Back Office > More actions > Team sync**. Check the number of records and the firm name before choosing **Share with [firm name]**. This shares all the unassigned records shown in that prompt.

#### A project with every new matter

Your firm can have a project made with every new matter. Open **Data model**, choose **Matters**, open **Settings** and turn on **Create a project with every new matter**. At a firm only a firm administrator can change it; without a firm account you decide. It applies to new matters only.

A new matter then gets a project of the same name, linked to the matter. At first it is only an entry in **Projects**, with no folder and no files. Everyone who can see the matter sees the project and can choose **Open project** to set it up on their computer. Whoever opens it first creates it for the firm; colleagues who open it later get the same project. Without a firm account, or with sync turned off, it is set up on your computer only. The project belongs to whoever created the matter. They can make it theirs alone in **Share** by turning off that the project follows its matters.

Until someone opens the project or renames it, it takes the matter's name whenever the matter is renamed, so a matter created as "Untitled" and named afterwards gives its project that name. When you archive a matter nobody has worked on, its project is archived with it, and restoring the matter restores the project. A project someone has opened or changed keeps its name and stays when its matter is archived.

When a project that follows its matters gets another matter, LegalWork asks **Add another matter?** first: that matter's people get the project too. Choose **Add matter** or **Cancel**.

To give every project another field, such as a court case number, open **Data model**, choose **Projects** and add the field. It appears in **Project details** of every project. The fields LegalWork needs (Name, Matters, Clients and Project type) are locked, like those of Matters and Clients.

### Records from other systems

Your firm can keep **Matters** (and with them **Clients**) in another system, such as its practice-management software, and see them in Back Office. LegalWork then keeps each matter's name and file number up to date from that system, and its client too when you also take clients from there. Everything else works as usual: projects, tasks, deadlines, sharing and fields your firm adds.

**Connect a system.** Open **Data model**, choose **Matters** (or **Clients**), open **Settings** and find **Records from another system**. At a firm only a firm administrator can connect, change or disconnect a system; without a firm account you decide. Others see the section without these buttons. The assistant can never connect or change a system. Choose **Connect a system** and fill in:

- **Name of the system**, for example RA-MICRO. Back Office uses it in its labels, such as **From RA-MICRO**.
- **How does LegalWork reach it?** Choose **From the computers in your office** if the system runs in your office network; each computer then reads it itself. Choose **From your firm's server** if the system has a web address; this needs your firm's record sync. **From your firm's server** appears only where your firm's server offers it; otherwise the computers in your office reach the system, and a system set up for the firm's server says so in its section so that an administrator can change it to the computers.
- **Address**: it starts with `https://`, or with `http://` for a system in your office network. It must not contain the access key, a user name or a password. For your firm's server it starts with `https://` and uses no port other than 443 (the standard one); for a system on another port, choose the computers in your office. Your IT or the system's provider gives you the address and the access key.
- **Access key**: saved on this computer (or, for your firm's server, at your firm's server, where it has at least 8 characters). It never appears in a record, the history or a message.
- For matters, **Also take clients from this system** takes the clients from there too.

**Connect** first tests the connection. If it fails, nothing is saved and the dialog says why. When your firm makes a project with every new matter, the dialog says that a project record is also made for each matter from the system.

**What you see after connecting.** The section says where the records come from, when they were last updated and how many there are, or the problem in plain words. Matters from the system show a chip **From RA-MICRO** in their panel. Their name and file number (and their client, when clients come from the system too) are changed in the other system, so in Back Office they are read-only with the hint **Change this in RA-MICRO.** Fields your firm added stay editable. Matters are added and removed in the other system, so the table has no **Add new** row, pickers offer no **Create**, and a matter from the system cannot be archived here. While the table is empty it says that new ones appear within 15 minutes; that needs a computer connected to the system (or your firm's server) to be running. Matters that were in Back Office before you connected stay ordinary matters. One whose source ID (for example from a CSV import) is the system's own ID for it is taken over and kept up to date from then on.

**Details.** Open a matter: **Details from RA-MICRO** shows what the system says about it, with **As of** and its time, and **Refresh**. If the system cannot be reached, you see the last copy this computer read, with the problem. **Open in RA-MICRO** opens the matter in your web browser when the system offers a link.

**This computer.** When the computers in your office reach the system, each computer needs the access key once. The section says **This computer: Connected** or **This computer: Not connected**. Choose **Connect this computer** and enter the access key; any member can do this on their own computer. You can also choose **Connect** in a matter's details. **Change access key** replaces the key on this computer.

**Changing the address.** A changed address always needs the access key again. In **Change connection** the dialog says **You changed the address. Enter the access key again.** When an administrator changed the address, each computer shows **This computer: Not connected** until its user enters the key again; until then this computer does not contact the system at all.

**Updates and removals.** Matters are updated about every 15 minutes while LegalWork runs, and fully once a day. **Update now** updates them at once (at most once a minute). A matter that is no longer in the system is archived in Back Office, not deleted, and comes back if the system lists it again. When many matters would go at once (more than 20 and more than a tenth, or all of them), nothing is removed and the section says so. A firm administrator (without a firm account, you) can then check the system and choose **Remove N matters**; the confirmation names the number, and exactly those matters are removed. The section then says how many were archived. With a firm account you only see, and remove, the matters you may read; others may still see some held for them. A member who is not an administrator sees the same notice without the button, and that a firm administrator who can open them can remove them. If the list changed in the meantime, nothing is removed, the section says **The records to remove changed. Look again.** and shows the new number.

**Disconnect.** Choose **Disconnect** and confirm. Matters stay in LegalWork and become ordinary records you can edit. They are no longer updated. The access key is removed from this computer.

A table loads its records as you scroll: more rows load when you near the end, and **Show more** loads them by hand. The count beside the view name is the number of all matching records, and search, filters, sorting and column totals cover all of them, not only the loaded rows. **Select all rows** selects the rows loaded so far. To act on more records, scroll further first, then check the selected count before choosing **Archive** or **Restore**. If records cannot be loaded, the table says so; choose **Try again**.

Drag the resize handle at a column's right edge to change its width. With the handle focused, use **Left Arrow** and **Right Arrow** for small adjustments. Drag the column name to move the column.

Choose **Options > Row height**. **Compact** uses single-line cells, **Tall** gives all rows more room and wraps text up to three lines, and **Fit to text** grows each row to show the full text. Your choice is remembered for that table or saved view on this device. Open a record to read its full text and line breaks in the right-hand panel. When editing a text field there, press **Enter** to add a line break and select **Save** to keep the changes.

### Filtering records

Use **Search records** beside **Filter** to search the current object's readable fields, including linked record names. Results update as you type and combine with active filters. The × in the search box clears the search. Search stays visible in Table, Kanban, Calendar and List.

Choose **Filter** above the records. The first row starts with **Name** and **contains**: enter text, then choose **Apply filters**. Change **Field** to another accessible property and choose its **Condition** and **Value**. Type in the field picker's search box to find a property. Text, numbers, dates, Yes/No fields, linked records, selection fields, currency amounts and files are supported. Linked-record values use the same searchable picker as table cells. Currency filters include an explicit three-letter currency; comparisons use that currency only. File filters match filenames or check whether a file exists.

Choose **Add filter** for more conditions, then **All rules** or **Any rule**. The preview count shows the result within the current search and archive selection. **Apply filters** updates the records; cancelling or closing the panel keeps the applied filters. Active filters appear above the records. Click a filter's × to remove it, or choose **Filter > Clear filters** to remove all of them.

Filtering applies to Table, Kanban, Calendar and List. For a saved view, choose **Options > Save view** to retain its filters, or create a view with the current filters. Private notes are not offered as shared-view filters; financial fields follow your billing access.

### Working with the assistant

The assistant can link record names in its answers. Click a record link to open the item in a **Back Office** tab beside the chat. Chat links reuse that tab while your other Back Office tabs keep their own views.

The main Assistant and ordinary project chats can read and update Back Office records, including custom objects. Ask for the result you need, for example, “Create a project for this client's acquisition and connect the client and matter.” The agent discovers your current model and project fields, checks for existing records, creates missing records supported by your request or sources, and links them through project metadata. It verifies the saved links before reporting completion. Creating a project does not automatically create billing records or fill unknown details.

The same workflow applies when a project chat sets itself up from documents or receives delegated work. Records are shared CRM items; linking them to another project keeps their identity. The agent preserves existing values, respects each field's selectable-record filters and asks about ambiguous identities or missing required facts. Custom People types remain ordinary editable options. Changes to the model itself are a separate requested action with a preview for affected records. Back Office and project permissions still apply.

Use **Filter**, **Sort** and **Options** to control the table. Drag column headers to reorder them and drag their borders to resize them. Open the view selector, such as **All Matters**, then **Add view**. Name the view and choose **Table**, **Kanban**, **Calendar** or **List**. Kanban requires a select or single-relation field for its stages. Calendar uses a date field and supports day, week and month. Saved views keep their layout, columns, search, filters and sort. Switch views in the selector without reloading the page. A saved view’s options allow editing its name and configuration or deleting it. Deleting a view keeps its records. Use **Options > Save view** to update the selected view’s current filters and columns, or **Add view** to save another view. Use **Search records** beside **Filter** to search the current view. Archiving saved time entries asks you to review the selected entries and choose **Remove** or **Cancel**. **Options > Show archive** displays archived records. Open a record's **Record options > Restore record** to restore it.

Drag a Kanban card onto another stage to update its grouping field. The card moves on release while LegalWork saves the change. If the save fails, the board shows the current stored stage and an error. Press **Esc** before releasing to cancel a drag. Each Kanban column loads its own cards and shows how many records it holds. The calendar loads the records of the period on screen, up to 1,000 entries; with more, it says so, and search or a filter narrows it. Calendar cards can be dragged to another date, which updates the selected date field. Use a calendar day’s plus button to create a dated record. Creation and update timestamps are read-only. Cards and list rows open the same record panel and use the same field editors as Table.

The default **Legal Matter** template has optional **Matters** and **Client** links. Matter number, status, practice area and matter clients live on the linked matter. Use **Client** for a direct project assignment. Untouched starter templates update for future projects. Saved project values and customized templates are preserved.

On **Project Home > Project details**, click **Not set** or the current record name to open the same searchable dropdown as the Back Office table. Choose a record or create one there. A single selection saves immediately. For multiple records, each selection saves immediately. Clients of linked matters appear with **via [matter name]**. Several projects can link the same record.

Choose **Customize fields > Add field** for a custom role or field. A People field named Witnesses selects People records. Under **Selection settings**, set the selection rules, allow multiple records, or enable **Show as a quick action**. Each shortcut fills that specific field. The arrow beside a linked record opens it in Back Office. Its × removes the project link.

**Organisations** includes companies, courts, public authorities, law firms, associations and other institutions. Use **Organisation type** to distinguish them. Clients, people and matter parties can refer to an organisation.

Open **Data model** to manage visible objects and fields. Choose an object, then **New field > select a type** to configure a custom field. Protected fields retain the types and relationships LegalWork needs. Labels remain editable. Changes affecting existing records show a review before applying. Changes that would invalidate stored values remain blocked. **Settings** edits the object's names and the fields shown in its creation form. Custom objects can be archived and restored. **Add object** creates another directory type with a required Name field.

If **Data model** says that one of your objects has an ID that LegalWork needs, your firm made that object earlier under a name LegalWork now uses for one of its own features, such as tasks or notes. LegalWork keeps your object as it is, but cannot finish updating Back Office: the feature named in the notice and newer ones stay off, and tasks may stay on each computer. Until then LegalWork may refuse or hide some records of that object. An object can only be deleted if it has never held a record, not even an archived one; records are archived, never removed. If yours never had one, a model administrator asks the assistant to delete it (the **Data model** screen has no delete button), and LegalWork then finishes the update by itself. If it has or had records, you cannot solve this yourself: LegalWork support has to move the object. Select **Help**, then **Ask LegalWork**, and ask it to send a support ticket (see [Get support in chat](troubleshooting.md#get-support-in-chat)). A new object cannot take such an ID.

On your own computer, without a firm, LegalWork solves this by itself: it gives your object a new ID once and finishes the update. Nothing in your object changes: its name, records, fields, views, attachments, links and history stay. Back Office then tells you once which object it was; choose **OK** to close the notice. You now have two objects with the same name, for example your own **Tasks** and LegalWork's. To tell them apart, open **Back Office > Data model**, choose your object, open **Settings** and change its names. Apps, dashboards, project templates and links in earlier chats that used the old ID now reach LegalWork's object instead; ask the LegalWork assistant to point them to yours. Project fields that pick records of your object follow it by themselves. In the record history, the change shows as **Given a new ID by LegalWork**.

### Choose the fields in short forms

To add an ordered list, open **Back Office > Data model**, choose the object, then **New field > Text list** or **Named web links**. Name the field and save it. Use a text list when items are free text, including commas; use **Multi-select** for choices. These are separate field types. Existing fields are not converted.

Click the list cell in the table, or edit the field in the record panel. Choose **Add item** for each row. For a link, enter its label and a full address starting with `http://` or `https://`. Use the arrows to reorder items or the × to remove a row, then choose **Save**. Click a saved link's label to open it.

In a shared directory, sync with a platform that supports ordered lists before adding these fields. Older apps continue to sync and edit the fields they can display. Update LegalWork to see and edit lists, create records that require a list, or change shared data models and saved views that use lists. If a record creation is queued with an update message, open **More actions > Team sync** to review it.

If your version supports previews for newer fields, open a record and select **Home** to see those fields. They show the field name and a read-only preview when available. Update LegalWork to open the full field or edit it.

Open **Back Office > Data model > choose an object > Settings**. Under **Fields shown when creating a record**, select the fields that should appear immediately, then **Save**. Other fields remain under **More details**. Required fields cannot be hidden. This configuration controls the short forms in project and relation pickers. The record sidebar shows the full list of properties. The initial Matter selection is Clients and File number in addition to the required Name. Editing the data model requires model-management permission. Team configuration requires a platform version that supports this setting.

### People and types

People includes internal team members and external contacts in one directory. **Type** is a normal select field: Partner, Counsel, Associate, Assistant, Operations, Freelancer, Other team member and External contact are starting options. A model editor can open **Data model > People > Type**, edit **Options, separated by commas**, and save additional types. The assistant can also update the model. Types are not tied to employee status or app permissions.

New people start with **Active** enabled and Type set to External contact when that option exists. Choose the actual type explicitly. Existing people keep their existing details and assignments; the upgrade enables Active without guessing their type. Set Active to false when someone should stop appearing in new active-team assignments. Existing project links remain readable.

### Folder fields

Open a client, matter, project or other record with a folder field in [Back Office](legalwork://app/back-office). Look for **Folders** or the name your firm gave the field. Hover over a folder name to see its path. Select the name to open the folder in **Files**. A folder that exists only on this computer opens in the desktop file manager. **Folder unavailable** means the storage connection, account, permission or device needs attention. Reconnect the original storage before creating another folder.

- New links to LegalStorage, team storage, network drives and recognized sync folders are visible to everyone who can see the record. This also applies to automatically created folders. Existing links keep their settings. A folder created inside a private link starts private.
- Open **Share > What is shared > Folder connections**. If you see **No folders linked**, choose **Link or create folder…**. Select a folder or create one in a writable location. Review the switch and choose **Save**. **Cancel** discards the link and switch changes. Any folder you created remains in storage.
- If you can edit the record, turn off a link you own to keep it private. Turn it on again to show it to everyone with record access. A link you add with view-only access stays private. **Only on this computer** and **Personal connection** have no switch because colleagues cannot use these connections.
- The storage provider controls who can open the folder. People who already have storage access may see the folder there even when the link is private. Sharing a link never grants file access.
- In an empty **Folders** field, choose **Link or create folder…**. Choose **Link existing folder** to browse or **Create folder** to start with the suggested location and name. If several clients are linked, choose **Create folder for [client name]**.
- If a matter needs a client, select an existing one under **Filing client** or choose **Create Client**, enter the details and select **Create and select**. LegalWork links the client to the matter and opens the folder picker. Canceling folder creation keeps that client link.
- Edit the suggested name or use the arrow beside the path to go up a level. At the top, go back once more to choose another storage connection. Open a folder with the arrow beside its name. These choices apply to this record only.
- If the folder exists, LegalWork shows a notice. Select **Choose folder** to link it. You can also select an existing folder from the list. If a file has the same name, change the name or location.
- For a new folder, select **Create folder** to confirm. In the suggested location, LegalWork creates missing parent folders as needed. **Cancel** leaves storage unchanged.
- If a location changes or storage refuses the request, the dialog keeps the error visible. Choose **Try again** to review the path before confirming. Existing matters do not get a folder automatically.
- If the field allows more folders, choose **+** to link another. Open **…** beside a folder to make it the main folder, move it up or down, or **Unlink** it without deleting files. Change a folder marked **Linked in storage** in Files using the original client or matter action.
- You can link folders while a record is still **On this computer**. Open **Share** to choose which links will be visible when the record joins the firm. Saving a link does not start team sync. When the record syncs, its folders keep their order and privacy settings. Device-only folders stay private on this computer. Files stay where they are.
- A project's **Folders** are its working folders. Open the project on this computer before changing those connections. Changing the main folder changes where the project puts new files.

#### Add or edit a folder field

Open **Back Office > Data model** and select a record type. In **Fields**, select **Folders** to edit the built-in field on Matters, Clients or Projects. To add a folder field to any record type, choose **New field > Folder** and give it a name.

Choose **Default storage**. Enter an existing path relative to the top of that storage, for example `Casework/Active`, or leave it blank to start at the top. Set the **Folder name pattern**, choose whether to **Allow multiple folders** and select **Save**. Existing files and links keep their locations and visibility.

Use `{name}` for the record name, `{fileNumber}` for the matter number, and `{client.name}`, `{matter.name}` or `{project.name}` for a related name available during creation. For example, `{fileNumber} - {name}` gives **2026 42 - Lease** for matter number **2026/42**. If an unrelated file or folder already has that name, select the existing folder deliberately or use another name.

#### Configure folder creation

Open **Back Office > Data model**, select the record type and open **Settings > Folder creation**. Turn **Create missing folders automatically** on or off. If the record type has several folder fields, each has its own switch.

- Under **Matters**, set **Require a client when filing a matter** and choose the **Folder hierarchy**. **Client / Matter** reuses a linked client folder or makes one first. **Matter / Client** creates the matter folder first. **Project / Client / Matter** adds a project folder when starting a new hierarchy. **Separate roots** uses each record type's own storage and base path. Existing links take precedence. Choose a filing client when a matter has several.
- Under **Projects**, choose whether to **Require a matter for legal projects**.

Choose **Save**. If LegalWork shows a preview, review the affected records and choose **Apply change**.

### File fields

Fee agreements have **Signed agreement**, and invoices have **Invoice PDF**. For another attachment field, open **Data model > choose an object > New field > File**. Enable **Allow several files** for up to 20 attachments in a custom field. Each file can be up to 10 MB.

Click a file field and choose **Attach a copy**, or **Choose from a project** to browse an existing project file. This creates an immutable copy with its own identity. Its access follows the Back Office record and field; the original file and its project permissions stay unchanged. Uploading a replacement creates a new version identity. Click the filename to preview the attached version in the document viewer, or choose **Download**. The preview is read only. Removing an attachment from a field does not delete the original project file.

Files work locally without a platform update or team sync. With firm sharing enabled, the verified attachment bytes are uploaded before the record references them. Other authorized computers download and cache the same version when it is opened. Financial and private fields keep their existing restrictions. CSV export includes attachment names. Full document-management workflows remain separate.

To import many records, give the assistant your source data and tell it which records to create and how they relate. It can prepare the rows in a script and save up to 500 records per request across standard or custom CRM models. If a row fails validation, the entire batch is rolled back. Earlier completed batches remain saved. Use **More actions > Export CSV** to export the records and fields you may read.

Back Office opens one directory automatically. When your firm syncs its records, it uses the firm workspace and syncs subsequent edits automatically. With sync off it uses local records, and the table says why: **Your firm has turned off sync** or **Sharing needs a subscription**. Open **More actions > Team sync** to review sync status and queued edits. Back Office team sync is on by default for subscribed firms. An administrator turns sync off or on under **Policies > Sharing** on the platform; one switch there covers Back Office records and projects, and turning it on needs a subscription. When sharing starts, your desktop automatically uploads records created under your firm account and keeps existing project links. Records waiting for their first sync appear in the Back Office table on the source computer with **On this computer** beside their name. Edit these rows directly on this computer. Choose **Team sync** to review sharing. File attachments become available in the firm directory after the record is shared. If records on this computer have no firm assigned, open **More actions > Team sync** and choose **Share with [firm name]** only if those records belong to that firm. Records requiring additional permissions or compatible fields stay on the computer. Shared project links require the project to be shared with that firm. Who sees a project can follow its matters (see [Who sees what](#who-sees-what)). Administrator permissions separately control editing records, customizing the data model, and access to billing data such as rates, time entries and invoices.

Offline record edits remain queued. Model changes require an online connection. Open **More actions > Team sync** to compare your edits with the team version. **Apply my changes** reapplies the reviewed fields to the latest team record. If that record changes again, review it again. **Discard queued edit** removes that record's queued edits and reloads the team version after confirmation. If access is revoked, the managed replica is cleared while queued edits remain available for resolution. Signing out warns about pending changes.

The starter model includes fee agreements, time entries, billing items and invoices under **More** as data foundations. Currency amounts are kept separate by currency. A matter's value in dispute describes the case value. Private work notes, client-facing narratives and financial fields have separate access rules. Open **Time** to record work, review submitted entries and issue invoices.

### Who sees what

Every record your firm keeps has people who see it. At the bottom of a record's panel, beside **Share**, a short line says who: **Everyone in the firm**, **Only you**, or a number of people, such as **3 people**. **and linked records** means more people see it through a linked record.

To change it, choose **Share** in the record's panel. The dialog shows the owner first; the owner always manages the record and can't be removed. Choose **Add people** to add **Everyone in your firm** or a colleague. Each line has a role:

- **Can view**: sees the record but can't change it.
- **Can edit**: also changes its fields, archives and restores it.
- **Can manage**: also changes who sees it.

Open a role to change it or choose **Remove**, then **Save**. If you remove yourself from a record you don't own, LegalWork asks once, as you may no longer have access after saving. Groups set up by your firm are kept as they are.

**Following.** Some records can take their people from a linked record: a project from its matters, for example. With **Also the people of its matters** checked, everyone who sees one of its matters sees the project too. The dialog lists them below, with **Through** and the record they come from. Change who sees the matter to change them. A record that takes its people from the records linking to it, such as a client from the matters that name it, can only be added to such a record by someone who can edit it: otherwise you see **You need edit access to the linked record to link it here.**

If you may not change who sees a record, the same dialog is read only and says who can. Sharing needs your firm account and your firm's sync: without an account the dialog says **Sign in with Eigenwelt to share records with your firm.**, and with sync off or without a subscription it says so. Records then stay on this computer. For records with a folder field, you can still set [folder link visibility](#folder-fields) before sync.

**Who sees new records.** Each record type has a rule for records created from now on. Open **Back Office > Data model**, choose the type, then **Settings**. Under **Who sees new …** choose **Everyone in the firm**, **Only the person who creates it** or **The people of a linked record**. For the last, choose which linked record under **Choose a linked record**, such as **its matters** or **the matters that name this client**; the rule is saved once you have chosen it. A change is saved at once and applies to new records only: existing records keep who sees them.

To bring existing records in line, choose **Apply to existing…**. The confirmation says how many records change and how many of them are private to someone else today. Applying changes who sees those too, private projects included, so read the numbers before you choose **Apply**. Afterwards a line says how many changed, for example **3 clients changed.** Your firm's data service needs an update for this on older installations; LegalWork says so.

**Links to records you can't see.** A link to a record that isn't shared with you shows as **Restricted**, without its name, and can't be opened. Saving the record keeps the link; you can still remove it.

**What a firm administrator can do.** A firm administrator changes the rules of record types and the sharing of records they can see. Being administrator doesn't show them any record: they see a record only when it is shared with them. Others see the rule with **A firm administrator decides this.**

**The assistant** works only with what you may see and change. A record shared with you to view only stays unchanged, and the assistant tells you. It can't change who sees a record or a type's rule: do that with **Share** or in the type's **Settings**.

**Older app versions** see a record shared with the firm as before, and named people too. A record someone sees only through following or a group doesn't show for them until they update LegalWork. They can still edit the records they see; who sees them stays as set.

### History and verification

Open a saved record and choose **History** beside **Home**. Entries show who made each change, when it was recorded, and the previous and new values using the field definitions from that time. **Load earlier entries** shows older revisions. **Entry details** shows the model version, identity source and proof fingerprint. Archived records keep their history; use **Options > Show archive** to open one.

Click an attachment filename in **History** to download the version from that revision, including a version removed from the current record. Your current and historical access rights still apply. Removing a file reference does not overwrite its earlier bytes.

History and exports apply both historical and current access rules. Model administration does not grant access to financial fields or somebody else's private notes. Restricted related matters and projects stay restricted. Some original details may therefore be hidden. A record's history is unavailable after its access is revoked. A dated baseline identifies existing data captured when this history system was enabled; it does not claim that earlier activity was verified when it occurred.

Choose **Export history** to download signed JSON containing the authorized selection, proof chains and the number of original payloads withheld. It includes previous values that you are authorized to read. Keep the JSON unchanged for verification. It is a history selection, not a complete database backup, and does not include attachment bytes. The assistant can inspect record, model and saved-view history, export a selection, or verify an existing export separately from the current Back Office history.

**Verification** explains where signatures were checked and whether an independent checkpoint has been acknowledged. Signatures make changed entries detectable. Separately retained, trusted checkpoints also help detect a restored older copy. Verifying an export against checkpoints copied from that same export establishes consistency, without independent rollback evidence. Retain Back Office history exports and trusted checkpoints separately according to your firm's evidence-retention process. This protects Back Office changes, not other app activity. Local verification cannot independently detect replacing the whole computer's database, keys and checkpoints together.

Local record history works without team sync or a platform connection. Shared history shows accepted team changes, uses current platform permissions and requires a supporting platform version and a connection. Pending edits remain in **More actions > changes pending** until accepted. An older or unreachable platform does not cause LegalWork to substitute cached team history for an authorization check.

If your firm removes record or field access, LegalWork clears those copied values from its managed record and history cache. The firm history is checked with your current permissions. Queued edits keep the fields you actually changed, with inaccessible fields removed and affected drafts held for review. A disconnected team directory retains only the remaining plain authored fields for review; copied file/relationship details and privileged values are removed from those proposals. Reconnect with permission before sending them.

Queued drafts belong to the account and platform that created them. Switching accounts clears managed team records and history from the previous connection. The remaining plain fields you authored stay held for review, and another account cannot send or discard them. Sign back in with the same account on the same platform, open **Back Office > More actions > Team sync**, and compare them before choosing **Apply my changes** or **Discard queued edit**. Drafts from older builds without a recorded author are preserved outside the automatic sync queue. An administrator must investigate and manually re-enter authorized changes; the app does not assign these old drafts to a new account.

#### Version history

Projects and what they hold keep a plain **Version history** instead of signed history: tasks, calendar entries, notes, Tabular Reviews and connected folders. Their tab is called **Version history**. It lists every saved version, newest first, with who saved it and when. These versions carry no signature and no fingerprint, and **Export history** does not include them. Records of other types, such as clients, matters, time entries and invoices, keep signed history as before.

An item that had signed history before this change keeps its signed entries. Its next change starts the version history: the entry **started the version history** marks the point, and the signed entries below it stay as they were. Review runs keep no history.

### Erase an item permanently

You can erase a task, a calendar entry, a note or a Tabular Review that you own and that nobody else sees. Open it in Back Office, choose the options button at the foot of its panel, then **Erase permanently**. LegalWork asks once more. **Erase permanently** deletes its content, its earlier versions, its notes and its files, on this computer and, for an item of your firm, at your firm. This cannot be undone.

What stays is an archived entry named **Erased** in its project, and a record of who erased it and when. An erased item stays erased: it cannot be changed, restored or made again, on this computer or any other. A computer on which the item was changed before this update keeps that change in its own signed history. A change to the item that another computer had not sent yet is not sent any more.

Erase removes the item itself. Other places that mention it stay as they are: a chat in which the assistant read or wrote it keeps that text, a time entry or time suggestion recorded from work on it can still name it, the audit log on this computer keeps the file name of a note, and a backup of your firm's server keeps the item until that backup expires.

Erasing a note removes it from LegalWork, from your firm's server and from every computer signed in to it, including its file in the project's **Notes** folder and its copies in LegalWork's sync trash. On a computer that had the note, a file under its name is removed, even with changes made there. Erasing a Tabular Review also erases its earlier runs and their files. A copy LegalWork made when two edits clashed is a note of its own and stays; erase it separately if you want it gone.

A copy someone made outside LegalWork, or a file that a cloud or shared folder brings back to a computer that never had the note, is a new note: LegalWork gives it the next free name, for example `Meeting (2).md`, and for 7 days the project's sync status says **A note with this name was erased. This note is now named …** A note you create with **Add note** under an erased note's name gets the next free name in the same way. If a note is open when it is erased, LegalWork stops saving it and says **This note was erased.** If a file cannot be removed or renamed yet (for example, because the folder is read-only), the sync status says so, the file does not sync, and LegalWork tries again at the next sync.

Erase is not offered for:

- an item someone else owns, or one that others see, for example a task in a project shared with your firm,
- a task that came in through Intake,
- a Tabular Review while it runs: stop it first,
- this computer's own copy of a note or Tabular Review of your firm, kept while its project does not sync: erase it in your firm's directory once the project syncs again,
- a project: use **Remove project**, or **Leave project** if it is shared with you,
- records with signed history, such as clients, matters and time entries: archive them instead,
- items from before this update: they keep their signed history and cannot be erased.

The assistant cannot erase items. In your firm's directory, erasing needs a firm server that supports it; an older one answers **Erase needs a newer firm server.**

Time entries, workday sources, approvals, work products and invoices are covered in [Time tracking and billing](time-tracking.md).
