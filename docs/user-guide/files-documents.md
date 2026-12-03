# Files and document editors

## The Files page

Select **Files** in the left navigation to see all your documents in one place, like a document management system. Select a location, then open folders as in a file manager. The path at the top takes you back. The browser's back and forward buttons work too.

The locations are:

- **Legal storage**: LegalWork's own drive. It starts empty: make your own folders, for example a folder per client with a folder per matter in it, and put files anywhere.
- Your network drives and the folders of sync apps on this computer, such as SharePoint, OneDrive, Google Drive or Tresorit.
- **Local projects**: projects that are in none of these drives, only on this computer. They are never shared: sharing one moves it into Legal storage first.
- Every storage you connected under **Settings > Integrations**.

### Projects in folders

A project is a folder, and the folder's name is the project's name. When you create a project, **Project folder** shows the drives: open a drive and its folders, then either:

- select a folder to make that folder the project, for example a matter's folder that already holds its documents, or
- select **New folder** and type a name: the project gets a new folder with that name where you are, or
- select **Choose a folder on this computer…** to pick any folder on your computer in its own window, for example one in Documents. The project stays in that folder and is listed under **Local projects**. A folder you pick inside one of the drives counts as chosen there.

When the folder you choose, or a folder above it, is linked to a matter or client, the dialog fills in **Link Matter** and **Link Client** with it right away. Choosing another folder updates them; a matter or client you picked yourself stays.

A project can't go inside another project, and a folder that holds a project can't become one. In **Local projects** you can only make a new folder. The dialog starts in Legal storage.

On the Files page, **New project** opens the dialog with a new folder in the folder you are in. A folder's **…** menu has **Make this a project**. A project's folder shows a project mark; select **Open project** to go to it.

### Share a folder

Legal storage is your firm's: while you are signed in to your firm, its folders and files sync with your firm's service. Everyone has the same folders in the same places, but sees only what is shared with them. A new folder is yours alone until you share it, or a folder it is in.

Right-click a folder in **Legal storage** or open its **…** menu and choose **Share…**. Turn on **Everyone in your firm**, or add colleagues one by one with **Add a colleague…**, and give each a role:

- **Can view**: sees the folder with everything in it, and reads its files.
- **Can edit**: also adds, changes and removes files and folders, and creates projects in it.
- **Can manage**: also changes who has access, and moves it.

Access to a folder includes everything in it: its folders, files and projects. **Access from folders above** lists what folders above pass down to this one. Only managers change who has access; others see it read-only. A project's folder is shared the same way, here or with **Share** on the project's **Home**.

When a colleague's access ends, the folder leaves their computer. Nothing is deleted: LegalWork keeps that copy in its own data folder. Files of the folder that were not synced yet stay in that copy too.

### Folders marked Name only

When a colleague shares a folder or project that sits deeper in their folders, it appears at the same place for you. The folders above it show **Name only** with a lock: you see their names, so you find what is shared with you where it is, but nothing else in them. You can't add files, folders or projects to them, or rename, move, delete, link or share them. Changes you make to them in Finder or File Explorer are undone. Inside the folder shared with you, work as usual. When the owner shares the folder above with you too, it becomes a normal folder.

If **Share…** says the folder is not at your firm yet, sign in to your firm. Your firm's service must also support Legal storage; until it does, Legal storage stays on this computer and its projects are shared as usual.

### Link a folder to a client or matter

Any folder can be linked, whether it is a project or not. Right-click a folder or open its **…** menu and choose **Link to client or matter…**, then choose the client or matter. A linked folder shows the client or matter as a badge beside its name. When the folder is a project, the client or matter becomes the project's own, as in its project details. Projects you create in the folder, or in a folder inside it, get it too. Folders inside a project can't be linked on their own.

- In **Legal storage**, the Back Office decides who gets the folder's projects: they are shared as the client or matter is. The window says with whom before you link. Projects already in the folder that you own are shared that way too.
- On a network drive or in a sync folder, whoever can open the folder gets its projects (see [Projects and sharing](projects-sharing.md)).

To change or remove a link, use **Link to client or matter…** again.

### Work with documents

- **Upload**: select **Upload**, or drag files and folders from your computer onto the list or onto a folder.
- **New folder**: adds a folder where you are.
- **Move**: drag a file or folder onto another folder. A folder that is or holds a project can't be moved, renamed or deleted here yet; rename a project in the app.
- **Rename** and **Delete**: right-click a row or open its **…** menu.
- **Search**: type in **Search files** to find files by name in the current folder and its subfolders.
- **Open**: select a file. Files on your drives open in their own app, such as Word, and changes save in place. Files in connected storage open at their web address when the service has one, otherwise as a copy.

A project in Legal storage is synced with your firm as soon as it is there: it is yours alone until it, or a folder it is in, is shared. When a colleague renames or moves a folder, or you do it in Finder or File Explorer, the projects in it move along. A project a colleague shares with you appears where it is in their Legal storage, or at the top of yours when it is in no folder there.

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
