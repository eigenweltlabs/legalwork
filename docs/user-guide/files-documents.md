# Files and document editors

## The Files page

Select **Files** in the left navigation to see all your documents in one place, like a document management system. Select a location, then open folders as in a file manager. The path at the top takes you back. The browser's back and forward buttons work too.

The locations are:

- **LegalStorage**: your firm's document storage. See [LegalStorage](#legalstorage).
- Your connected storage, including network drives and sync folders such as S:, OneDrive or Tresorit. A connection to all of Tresorit opens Tresorit Drive, with all your tresors, when it is on.

Projects are not folders here. A project connects to the folders it works with, for example a folder in LegalStorage. See [Projects and sharing](projects-sharing.md).

### Add file storage

1. Open **Files** in the left navigation. If you're inside a location, select **Files** at the start of the path.
2. Select **Add** to open **Integrations > Files & storage**. If LegalWork detects any network drives or sync folders on this device that you haven't added yet, it offers to connect them first.
3. Choose **Connect** beside a location to add the entire drive or sync folder. It appears in **Files** and **Memory Drive**, and agents in every chat can use it with your permissions. Connecting the last suggestion returns you to **Files**.

To set up another service, choose **Continue to Integrations**. If there are no suggestions, **Add** takes you straight there. Select the provider and choose **Connect**. See [Connected storage](connected-storage.md) for setup and read-only access.

### Disconnect storage

In **Files**, right-click the location or select its **…** menu. Choose **Disconnect storage**, check the name and confirm. This removes your connection from **Files** and **Memory Drive** in every project. Your files stay where they are. If your device still detects the drive or sync folder, you can reconnect it with **Add**.

For optional team storage, choose **Remove from this workspace** and confirm with **Remove**. Your teammates keep their access. LegalStorage and storage your firm adds automatically stay connected. For a linked cloud account, choose **Open Integrations** to manage the account.

### Work with documents

- **Upload**: select the upload button (arrow up) at the top, or drag files and folders from your computer onto the list or onto a folder.
- Select **New folder** to start in the open folder. Check the full path and choose **Create folder**. If the name already exists, choose **Choose folder** to open it. Use **Create and open** to continue making subfolders in the picker. Folders you create stay in storage if you cancel.
- **Move**: drag a file or folder onto another folder.
- **Rename** and **Delete**: right-click a row or open its **…** menu.
- **Search**: type in **Search files** to find files by name in the current folder and its subfolders.
- **Open**: select a file to see it beside the list, in the same viewer as in chats. You can edit supported files there; in LegalStorage, **Save** keeps a new version.
- **Open in app**: to work on a file in its own app, such as Word, open its **…** menu and choose **Open in app**. A file in LegalStorage opens from its folder synced to this computer, as on a shared drive: each time you save it, LegalStorage keeps a new version. The folder stays synced for two weeks after you last opened a file from it. If you can only view the file, changes to it are not saved. Files on your drives open where they are, so changes save in place. A file your sync app keeps only online, such as in Nextcloud or OneDrive, opens once that app is running and can download it. Files in connected storage open at their web address when the service has one, otherwise as a copy; changes to that copy are not saved back.

### Link a folder to a client or matter

In **Files**, right-click an accessible folder or open its **…** menu. Choose **Link to record…**, **Link to client…** or **Link to matter…**. Select a record type and, if it has several folder fields, the field. Search for the record, select it and choose **Link**. Changing the search clears the selection. **Already linked** means the selected field already contains this folder. New links to shared storage follow the record’s audience. Folders only on your computer and personal connections stay private. To keep a shareable link private from the start, open the record in Back Office and add it under **Share > What is shared > Folder connections** when the field is empty. Turn off the switch before choosing **Save**. A folder can have several record badges, including projects on this computer that have never synced. Select a badge in the list or in the open folder to open that record in Back Office. Manage individual connections in the record's [folder fields](back-office.md#folder-fields).

The storage provider still controls who can open the folder. Older storage links remain visible. To remove an older marker, use its original **Link to client…** or **Link to matter…** action and choose **Remove link**. On a firm still using the earlier model, a single marker can name one client or matter at a time.

## LegalStorage

LegalStorage is your firm's document storage. Its folders and files are kept by your firm's service, so you need to be signed in to your firm to use it. Everyone has the same folders in the same places, but sees only what is shared with them. Make your own folders, for example a folder per client with a folder per matter in it, and put files anywhere. A new folder is yours alone until you share it, or a folder it is in.

### LegalStorage in Finder and File Explorer

Sign in to your firm in the LegalWork desktop app and leave it running. Open **Finder > Locations > LegalStorage** on Mac or **File Explorer > LegalStorage** on Windows. The folders match **Files > LegalStorage** across all projects, including shared folders and folders you see by name only. If two people share top-level folders with the same name, look for the same short identifier shown in Files.

LegalWork lists this location once. When connecting a project or giving a wiki access to a folder, choose **LegalStorage** in the folder picker. You do not need to add the Finder or File Explorer location as a drive.

- On Mac, use a signed desktop build. If the location is missing, open **System Settings > General > Login Items & Extensions**. Under **Extensions**, select **LegalStorage**, turn on **File Provider** and choose **Done**. If Finder cannot find the application, reopen LegalWork and wait for it to reconnect. Keep the existing location.
- On Windows, use a local drive with Cloud Files support. To keep a file offline, right-click it in File Explorer and choose **Always keep on this device**. Names Windows cannot represent remain available in **Files**.
- Open a file to download its contents. Save inside an editable folder to upload a new file or revision. Allow time for the sync to finish before quitting LegalWork. If someone saved a newer version, keep your changes under a different name and compare both copies in **Files**.
- Deleting a writable file in Finder or File Explorer while LegalWork is running moves it to **LegalStorage > Trash** after sync. Everyone sharing the file loses access until it is restored. Even when Finder warns about immediate deletion, you can recover the file from LegalStorage Trash. If someone saved a newer version, the newer file is kept.
- To free local space and keep the shared file, choose **Remove Download** on Mac or **Free up space** on Windows. Use **Files > LegalStorage** to manage sharing, rename or move items, and delete folders.
- Downloaded files can remain on the device. Signing out disconnects the location. Use a separate operating system account for each person on a shared computer.

### Share a folder

Right-click a folder in **LegalStorage** or open its **…** menu and choose **Share…**. Turn on **Everyone in your firm**, or add colleagues one by one with **Add a colleague…**, give each a role, then select **Save**:

- **Can view**: sees the folder with everything in it, and opens its files and their versions.
- **Can edit**: also adds, changes, moves and deletes files and folders, and restores them from the Trash or an older version.
- **Can manage**: also changes who has access, and links the folder to a client or matter.

Access to a folder includes everything in it. **Access from folders above** lists what folders above pass down to this one. Only managers change who has access; others see it read-only. Shared folders show people on the folder, and shared files a small people mark.

If **Share…** says the folder can't be shared right now, check that you are signed in to your firm, then try again.

### Folders marked Name only

When a colleague shares a folder that sits deeper in their folders, it appears at the same place for you. The folders above it show **Name only** with a lock: you see their names, so you find what is shared with you where it is, but nothing else in them. You can't add files or folders to them, or rename, move, delete, link or share them. Inside the folder shared with you, work as usual. When the owner shares the folder above with you too, it becomes a normal folder.

### Versions

LegalStorage keeps every saved version of a file. Right-click a file or open its **…** menu and choose **Versions…**. The newest version is at the top and marked **Current**. Each version shows when it was saved, who saved it and its size.

- **Open** opens that version as a read-only copy, for example to read or compare it.
- **Restore** makes an older version current again. LegalWork asks first. The restored version is saved as the newest version and shows **Restored from version …**, so no version is lost.

Restoring needs **Can edit** on the folder.

### Activity

Managers of a folder can see what happened in it and in everything inside it. Right-click the folder or open its **…** menu and choose **Activity…**. The newest entry is at the top, for example **Anna Probe uploaded “Klage.docx” (version 3)**, with when it happened. Entries cover creating, renaming, moving, sharing, linking, deleting and restoring folders, and uploading, renaming, moving, deleting, restoring, restoring versions of and downloading files. Select **Load more** for older entries.

**Activity…** shows only for folders you manage. Activity can't be changed or deleted.

### Trash

Deleting a folder or file in LegalStorage moves it to the Trash; a folder goes there with everything in it. To get it back, open **LegalStorage** and select **Trash** at the top. Each item shows where it was, when it was deleted and by whom. Select **Restore** to put it back where it was.

- If something else now has the same name there, the restored item gets a number, such as **Contracts (2)**.
- If the folder it was in is also in the Trash, restore that folder first.
- The Trash shows only what you can edit. Nothing is removed from it automatically.

## Find and open a file

Use **Memory Drive** to browse workspace files and configured storage roots. Open a file into the side panel, or attach it to the composer so the assistant has a concrete target. File links in chat also open supported artifacts. Tabs allow documents to stay beside the conversation. Available context-menu actions depend on the file and runtime, including opening externally, revealing the file, downloading or saving a copy.

In a project chat, type **@** followed by part of a filename or folder path to find a file in the project's document folder, including its subfolders. Select it, or drag it from the project's file sidebar into the message box. Wait for the file badge, then send your request. Both methods link to the original project file without making an attachment copy. Later reads use its current saved contents, and edits apply to that file. Keep the file in place so the chat can reopen it. Files uploaded from your computer or brought in from another project are saved as separate chat copies.

Give an exact filename or attach the document when several copies exist. "This document" should mean the document actually open beside the chat. Check that the assistant is working on that version. Save pending edits before switching to a conflicting copy or accepting a discard prompt.

To search a project's files, type in the search box of the project's file sidebar, or press `Cmd/Ctrl+K` and choose **Local files**. Search finds every file by name. It also searches the text of text files and Office documents. Scanned PDFs, other PDFs and images are searched by name only until you prepare them: in the file sidebar, select **Prepare documents** below the results. Preparing reads these documents, with text recognition where needed, one after another in the background. While the sidebar stays open, their contents become searchable as they finish. Searching never starts this preparation on its own. Preparation is heavy background work: it waits while another heavy task such as an audio import runs (the sidebar names it) and pauses for a moment while you type or a chat answers, so LegalWork stays responsive.

File cards in chat show the filename without its folder path. Select a card to open the referenced file.

To reuse an attached document in another chat, copy the message and paste it into the message box. LegalWork keeps its source project and original filename, including spaces and special characters, and checks the file again when you send.

When preparing an email draft, the assistant can attach a document from the connected project folder or an attachment already retained locally. The draft and its saved attachment bytes remain in the project's local support folder; saving a draft does not move the original document.

When you send a message with a document from Memory Drive, the composer clears immediately. The outgoing message shows **Preparing attachments…** while LegalWork checks the file or saves an attachment copy when needed. If preparation or submission fails, your message and its attachments return to the composer so you can retry. Anything you typed meanwhile is kept separately and returns after you send or clear the restored draft.

## Supported work

| File type | What to use |
| --- | --- |
| Markdown and text | Read or edit in the text/Markdown panel; saved workspace files remain ordinary files. |
| Word `.docx` | Use the in-app editor for text, tracked changes and comments; ask the assistant to read, redline, comment, or accept/reject selected changes. |
| Excel `.xlsx` | Open the workbook in the spreadsheet editor; inspect the relevant sheet/range and verify saved changes. |
| PowerPoint `.pptx` | Open the presentation in the slide editor; inspect slides and verify the output after edits. |
| PDF | Read selected pages as text or with OCR, request visual page analysis, and create annotated, filled or signed copies. |
| HTML | Open the browser preview for generated reports, interactive review tables and other HTML artifacts. |
| Images, audio and video | Use the supported preview/player; unsupported formats may need an external app. |

Office-format rendering is editor-dependent. Complex Word layouts, spreadsheets and presentations should be checked in the target Office application when fidelity matters. Supporting a file extension is not a guarantee that every feature of that format is editable.

Document requests for the same file run in order. **Stop** cancels requests that are still waiting; already applied changes may finish saving and remain available for review. A timed-out document request does not mean the document is closed.

## Word review

For a document open in LegalWork, the assistant uses the live document tools and makes tracked suggestions in that document. Review comments and changes in the editor. Ask it to accept or reject particular changes when you intend to finalize them. Existing changes from other reviewers should be distinguished from the assistant's changes.

For a focused redline, ask the assistant to change only the necessary words and keep other negotiation ideas in its summary. You can ask it to read back how a clause would read with pending text changes applied, including suggestions from other reviewers. This preview leaves every revision pending. For a bilingual document, ask it to compare the meaning of both versions before you accept changes.

Bilingual Word tables retain their text columns, including rows with unused space at the end. You can review both language columns together in the in-app editor.

For a letterhead or unfamiliar template, ask the assistant to inspect the writing areas first. It can distinguish the main text from table cells, positioned text boxes, headers, footers and footnotes, and read the page geometry and reserved wrapping areas without generating images. It can request a page image when a visual question needs one. These inspection images stay out of the chat and do not change your view. Ask it to add a letter to the main text or to fill a specific template field. New letters use separate Word paragraphs for the date, salutation, body and closing. Text placed inside an existing table or text box requires that area to be selected explicitly by the assistant.

While the assistant writes in the background, a small live document tile appears in the chat. Longer drafts appear in sections as edits are applied. Use the tile's arrow to open the same editor beside the chat, or its close button to hide the tile. If you switch to another document tab while the task continues, the working document returns to its tile. The tile uses the live editor without generating page images or consuming image tokens. It disappears when the task finishes; use the resulting file link to open the saved document.

Page-sized letterhead artwork keeps its position and transparent areas when you open or save the document. Body text appears in front of pictures that the template places behind the text and wraps around reserved header or footer objects, including transparent ones. New text inherits the template’s fonts and paragraph formatting. Addresses with manual line breaks use left alignment unless another alignment is explicitly requested.

Saving reuses unchanged embedded pictures and keeps the file compressed. Existing duplicate and unused image files are retained, so saving an already enlarged document may not reduce its size.

Word dims inactive headers and footers while you edit the body; LegalWork shows their print colors. This does not change the saved artwork. If Word shows nearly white body text on a white page-sized letterhead image, use **View > Switch Modes** to select a light page. Word’s dark page mode changes text colors but leaves that image white. This viewing mode does not change the document’s print colors.

For a document open in Microsoft Word with the add-in connected, use the live Word tools instead. For a file with neither live surface available, the bundled `docx-edit` skill can inspect and write a separate redlined copy. File-mode output names such as `.redlined.docx` identify a new deliverable, not a change to the open Word document. See [Office Add-ins](office-addins.md).

## PDF actions

Reopening a chat shows previously read PDFs as file cards. Choose a card to open the original document; large PDFs on a network drive are loaded when you open them, rather than being copied into the chat history response. The original file must still be available at its saved location.

Ask the assistant to read a PDF, optionally specifying pages, such as "Read pages 2 and 3." It normally extracts embedded text only. OCR never starts automatically: the result identifies pages without embedded text so the assistant can choose recognition or visual inspection. A page without embedded text may be a scan, an image or a blank page; an empty extraction does not establish that it is blank. You can ask for OCR of particular pages, or both embedded text and OCR. OCR is useful for scans, handwriting and visual additions that embedded text misses. Configure recognition under **Settings > AI Providers > Document recognition providers (OCR)**. OCR failures must be resolved or reported.

Long text results are read in portions, normally 16,000 characters and at most 80,000 per portion. The assistant can continue from the returned position. These text positions and character limits apply to extracted and recognized text only; they do not select PDF pages or reduce recognition work. Extraction is limited to 2 million characters per request; selecting fewer pages reduces the work. A result can have successful extraction across the requested pages while returning only a portion of the text. The assistant must continue reading before claiming to have reviewed all of it.

For visual inspection, you can ask the assistant to attach the PDF or selected pages to a model that accepts PDFs. Only the requested pages are included. Each PDF attachment must fit **2 MB including its encoded size**; a larger attachment returns an explanation without sending the PDF to the model. The assistant can select fewer pages or use text extraction, OCR, or both. OCR and ordinary text reads do not attach the PDF automatically. Reading and selecting pages leave the original file unchanged. Source PDFs can be at most **1 GiB (1,024 MiB)** and contain at most 1,000 pages. Files of 64 MiB or more are processed from disk rather than keeping the whole source in memory. Selected content that needs more than the processing budget returns an explanation: select fewer pages or optimize an unusually large page. A recognition request can process at most 100 OCR pages at a time.

The assistant chooses a built-in PDF reading option suited to the task: embedded text, direct PDF reading or OCR. If the first chosen option fails or leaves a specific uncertainty relevant to the answer, such as missing page content or garbled, implausible or inconsistent information, the assistant uses another applicable built-in option to resolve the affected content. It uses shell commands only if the applicable built-in options fail, are unavailable, or leave the relevant uncertainty unresolved. It stops once the information is clear and sufficient to answer.

Ask to annotate, fill a form or stamp a signature to use the bundled `pdf-tools` skill. The `/annotate`, `/fill-form`, `/sign` and `/open` commands are additional entry points where available. PDF actions normally produce `.annotated.pdf`, `.filled.pdf` or `.signed.pdf` copies beside the source. A signature stamp is a visual mark, not a promise of a cryptographic signature.

## Saving and source files

Memory Drive’s project files come from the connected document folder, or the local `files` folder for a project created without a chosen folder. Saved chat attachments and connected-storage working copies live in the project’s local `.legalwork` folder. File links and editors select the corresponding location automatically. Saving a working copy does not move your source documents.

OpenCode retains large tool results as internal project working files, with a bounded preview in the conversation. The assistant can read or search the saved result when it needs more detail without repeating the original operation. These working files preserve the original output, are organized by chat, follow the project's file permissions, and stay outside the document list. OpenCode removes retained outputs older than seven days; save lasting deliverables as ordinary project documents.

Check the returned output path and open the saved file. Local editor saves update workspace files or working copies. A connected-storage working copy requires **Save to [connection]** to publish changes back; automatic local saving does not publish it. See [Connected storage](connected-storage.md). Files created for a task can also be attached back to that task so they are discoverable from the work list.

Click a project file link inside a Markdown document to open it in a tab. Relative paths start in the folder containing the Markdown document. For example, a link to ../Review.md opens Review.md in the parent folder of the document.

Markdown files can include saved report and dashboard blocks. The chart renders within the document, and its **Open in tab** control opens a larger view. Assistant document cards open the file only when selected. See [Dashboards and reports](dashboards.md).
