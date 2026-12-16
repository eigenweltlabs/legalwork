# Personal Assistant

The Assistant is included with an active **Plus** or **Pro** plan, including
trials. Sync and using your own model do not include it. No separate add-on
is needed.

Without an eligible plan, click the Assistant avatar in the navigation rail,
then **Explore AI plans**. Choose **Plus** or **Pro**, complete the upgrade, and return to LegalWork.
The app checks your subscription and opens the Assistant once access is active.
If you already subscribe, use **Sign in** on the plan screen with that account.
**Maybe later** closes the introduction without changing your subscription.

If your plan ends or you sign out, Assistant messages, delegation, scheduled
Assistant work and proactive checks pause. Your saved conversations stay
available, and you can still stop delegated work. Reconnect an eligible account
to continue; ordinary project chats with your own model remain available.

Click the Assistant avatar in the navigation rail to coordinate work across your
projects. It appears below **Home** by default. The conversation uses the space beside the rail
and hides the chat sidebar. On first use, choose a name and appearance. Each
calendar day has its own chat. Scroll up to load earlier conversations.

After reopening the app, your saved Assistant conversation loads while account
and model updates continue in the background. Sending a message checks your current access and continues the conversation
you have open. A date change does not move a draft or an in-progress task into
a different conversation.

The Assistant receives your name, email address and organization from your
signed-in LegalWork account when available. It updates this context when you
switch accounts or sign out. Your account profile is separate from the name
and appearance you choose for the Assistant.

Open **Customize navigation** using the gear at the top of the chat sidebar. Under **Main actions**, you can reorder every entry, and show or hide **Time tracking** and the other apps in the sidebar ([Apps](apps.md)). **Back Office** is always in the sidebar.
Under **Chat sidebar**, tick **Sort projects by name** to list your projects and shared projects A–Z. New projects then take their place by name. Untick it to return to the order you dragged them into; dragging projects is off while sorting by name.
Under **Main actions**, toggle **Your assistant** to show or hide it, or drag
its handle to move it in the rail. Choose **Done** when finished.
To change its name or avatar, click the assistant at the top of its conversation, or open
**Settings > Assistant**. You can also ask in chat, for example, “Call yourself Maya.”
During first setup, saving the name shows the appearance picker in the conversation.
The selected avatar appears in the navigation rail, Customize navigation, and
Settings. Renaming later keeps the current appearance.

To choose the Assistant's model, click its name or avatar at the top of the
conversation, expand **Advanced**, and change **Model** or **Thinking effort**.
These preferences save automatically and apply to the next message. They stay
with the Assistant across daily chats and app restarts. Changing a model in a
regular chat does not change the Assistant's preferences, and changing the
Assistant's model does not change the default for regular chats. The home
screen uses the Assistant's preferences when no project is selected.

The Assistant uses one conversation tab. Subagents work in the background until
you open the small subagent toggle at the top of the chat and choose one. Their
tabs keep their own titles and close when the run finishes. You can reopen a
completed subagent from the same list to inspect its result. Opening another day
reuses the Assistant tab without replacing an open subagent.

When the Assistant is idle, your message appears in the chat as soon as you press
**Send**, including while attachments are uploading. Delivery continues in the
background. While it is busy, **Send** or Enter steers it: your message is
considered at the next model step without stopping the current work. Press
Cmd+Enter (Mac) or Ctrl+Enter (Windows) to queue it instead; queued messages stay
in the editable queue above the composer until their turn starts and do not also
appear as sent bubbles. If sending fails, your draft stays available and the chat
shows the delivery error. Choose **Steer** beside a queued message to have it
considered at the next model step without stopping the current work. Other messages and the queue's pause
state stay unchanged. See [Steer with a queued message](workspaces-chats.md#steer-with-a-queued-message).

Use the microphone button beside **Send** to dictate a message. Stop dictation
to review the text, or use its **Send** button to send it directly. The first
time you press it, LegalWork asks for microphone access. If access was refused,
allow LegalWork under **System Settings > Privacy & Security > Microphone**.
Dictation needs a transcription source: without Recorder set up, it uses your
firm's cloud transcription.

Hover over a message to see its time and copy button, or edit your own message.
These controls appear below the message without shifting the conversation.
You can also reach them with the keyboard.

Animated dots appear only while the Assistant writes a message to you. They stay
off during thinking, tool calls and waiting for delegated work. Each reply
arrives as a complete bubble, and the dots disappear as soon as that text is
finished, even if background work continues. They also stop when a run is
stopped or needs your answer or approval.

The Assistant uses emoji reactions on the left edge of your bubble for brief
acknowledgements, especially confirmations, answers to its questions and retries.
You can also ask for a specific reaction, such as “heart this message.” This
reacts to your current chat bubble and does not change any email or other record.
For example, a reaction to “yes” replaces a separate “I’ll do that” message,
including when work is delegated. Its next message carries the result or a
necessary question. Reactions mean receipt, not approval or completion, and
only appear before it replies or starts work. Reactions and the Assistant's
coordination tools are available in the Assistant workspace, not ordinary
project chats. Delegated workers do not react to your messages.

The Assistant remembers details you provide, such as your phone number, contact
email and booking preferences, in `.legalwork/user-details.md` inside its own
project folder. It checks these notes before asking again and can reuse relevant
details across days and app restarts. Tell it when a detail changes, to forget it,
or to use something only once. It passes only the details needed for the requested
work to a worker. These notes are separate from its follow-up conditions.

Ask the Assistant to find a project, check tasks or calendar entries, or delegate
work to a project chat. Delegated research and scheduled work run in separate
sessions and return their results to the Assistant. Permission requests remain
yours to answer; delegation does not grant additional project access.

Once a final result returns, the Assistant stops watching that delegated chat
and its subagents. Continuing an unrelated conversation there will not send
updates back to the Assistant. Ask the Assistant for a follow-up to start a new
round of delegated work. Pending questions and approvals keep the current round
open until the work returns a final result.

## Mini-bar: search and act from any app

The mini-bar runs on this computer and uses your existing projects and Assistant.

### Stopwatch and time tracking

From the unfiltered search, type **timer**, **stopwatch**, **time**, **Stoppuhr** or
**Zeiterfassung**, then press **Enter** on **Stopwatch**. The same action is in the
start suggestions; while a timer is running it moves to the top and shows its
elapsed time. This is the same timer as **Time** and the floating microphone bar.
Closing the mini-bar or restarting LegalWork does not reset it.

Use **Tab** to reach **Matter (optional)** and **Quick note**. Search a matter by
name or reference, use the arrow keys and **Enter** to choose it, then press
**⌘Enter** (**Ctrl+Enter** on Windows) to start or stop. A project in the foreground
does not assign its name as a billing matter. You can leave the matter blank and
assign it later. Changing the matter of a running timer applies to the entire
interval. **Esc** returns to your search without stopping the timer.

Stopping saves the interval for review. It does not automatically bill it or ask
an AI model to assess your day. Choose **Open Time in app**, or **Right Arrow >
Open in app** on the Stopwatch suggestion, to review the day timeline and save
a time entry. If time tracking is disabled, enable it in **Settings > Time tracking**;
an already running timer can still be stopped. Stopwatch controls work on the
local desktop server and do not require the personal Assistant's AI plan.

### Open the mini-bar
No cloud Assistant setup or project replication is required.

Project and wiki files use the same document folders as the main app, including
projects upgraded to separate local app data from their documents. New documents,
file copies, clipboard file references and dragging to Finder use those document
folders. Internal chat attachments and save-recovery records remain in the local
app data folder; they are not shown as ordinary search results.

Press **Command+Shift+Space** on macOS or **Ctrl+F8** on Windows to
open the floating mini-bar. Existing profiles keep their saved shortcut. To change it, open **Settings** and select **Assistant launcher** under **Global** in the overview or sidebar. On Windows, use **Ctrl+Enter** to confirm a form. A Command key mapped to Meta also works when Windows delivers it to LegalWork. Press the shortcut again or **Esc** from its start
screen to close it. You can also hover over the microphone bar and
choose its Assistant launcher button. Use **Show mini bar** or **Hide mini bar**
in the profile menu. When time tracking is enabled, the stopwatch remains beside
the microphone; hover over the bar to reveal the meeting and Assistant actions.
The private Timekeeping workspace is kept out of the launcher's project picker
and ordinary project, file and chat search; open it through **Time** in the app.
Under **Settings > Assistant launcher**,
**Show pending requests on the microphone bar** controls its count of open
questions and approvals. LegalWork must be running; **Settings >
Assistant launcher > Keep the Assistant available in the background** keeps
its shortcut available after you close the main window.

Type to search. **Browse files**, **Browse tasks**, **Browse chats** and the
other categories appear as you type their names. The default file alias is
**f**: type it and press **Space** or **Tab** to search files. Type a project
name or a period such as **last week**, **last month**, or **last 7 days** to narrow
results. **Last week** and **last month** appear as you type **last** and cover
the trailing week or month up to now. German phrases such as **letzte Woche**
and **letzter Monat** also work. Chosen filters stay visible in the input.
The current project receives preference when its name
matches. Wikis are kept separate from projects.
Result subtitles show the source icon directly beside its name, without an
extra “Project” or “Wiki” label. This works consistently for files, project
chats, tasks and recordings with a known source. A book identifies a Wiki;
the folder symbol identifies a project or added folder. Hover over the symbol
for its label. The primary icon still identifies the file format or result type.

With **Files** selected, type **projects**, **wiki**, or **folders** and press
**Enter** on **Projects only**, **Wikis only**, or **Added folders only** to
choose where to search. German words such as **Projekte**, **Wiki**, and
**Suchordner** work too. The source appears as a removable chip and combines
with file types, dates and search words. Choosing Wikis or added folders clears
any project scope; choosing a specific project instead clears an incompatible
source filter. **Added folders only** searches the extra folders configured in
**Settings > Assistant launcher**. Remove the chip to search all sources again;
with an empty input, **Backspace** removes the last filter. Switching to another
category clears the file source filter.

To change the result order, type **sort** or **sorted** (**sortieren** in German)
and press **Enter** on **Sort results**. Use **Up/Down** to choose **Name A–Z**,
**Name Z–A**, **Most recent**, **Oldest**, or **Relevance**,
then press **Enter**. **Esc** or **Left** closes the menu without changing the
order. The sort chip reopens this menu; its remove button restores relevance.
This works for search categories such as files and tasks and when browsing a
project's contents or a folder. It keeps source, type and date filters. “Updated” refers to the item's last change,
not when you last opened it. Sources with partial coverage remain marked as such.

Type **as** and continue toward **assistant** to put your personalized Assistant
first, ahead of matching projects, files and recent items. Press **Enter** to open it.

Hover over a row to highlight it. If more results are below, moving the pointer
to the bottom edge of the list expands the mini-bar. You can also scroll or use
**Up/Down** to reach those results. Press **Enter** to open the selected row. Chats, tasks,
projects and folders open inside the mini-bar where supported; files open in
their document workspace. Press **Right** for actions such as **Open in app**,
copying a file or reference, or **Hide**. **Esc** goes back one step. Hidden
suggestions can be restored through **Hidden items**. Find previous chats with
**Browse chats**. A chat appears after its first message. Recently opened chats with messages can also appear on the start screen. Search
filters apply to the current search; searches cannot be saved. The mini-bar has
no separate History or saved-searches screen.

When saving a document, use **Tab** to reach **Project**, then **Enter**,
**Space**, or **Down** to open its dropdown. Choose with **Up/Down** and
**Enter**. The **Folder** picker starts at **Project root** or your current
folder. Type to narrow the folders shown, press **Down** to select one, and
**Enter** or **Right** to browse inside it. **Left** goes up. With a folder row
focused, **Command+Enter** (**Ctrl+Enter** on Windows) selects that folder
directly; the button reads **Use folder {name}**. Returning focus to the search
field changes it back to **Use this folder**, confirming the folder currently
being browsed. **Esc** closes the picker before leaving the form.
The same folder picker is available when copying or moving files. Finish those
forms with **Copy** or **Move**, or use the same Command/Ctrl+Enter shortcut.

File search, templates and recent items are checked against the files that
currently exist. Recently opened Wiki files also appear here with their Wiki icon. Deleted files and folders drop out of the mini-bar; browsing
and open folder pickers refresh while visible. These checks do not repair or
change file deletion or sync behavior.

To ask a question, type it and press **Shift+Enter** or **Command+Enter**
(**Ctrl+Enter** on Windows). You can send the same text from a search without
retyping it. A new question from inside a project opens a fresh chat in that
project. A follow-up typed in an open mini-bar chat stays in that chat.

Type **n**, **new** or **neu** for creation actions. In an active project, press
**Enter** on **New chat** to open a chat in that project. Eigenwelt uses the
same work pane as the project’s **New chat** button, following your left or
right pane preference. When invoked from another app, **New chat in mini-bar**
opens a blank composer. Choose a destination when you send, as described below. **New chat in a project…**
lets you type a project name, choose it with the arrow keys and press **Enter** to
open the chat in Eigenwelt. A separate Assistant conversation shows only its own
messages when you scroll up. In the daily Assistant, scrolling up loads earlier days.
**Open in app** still moves an existing mini-bar
conversation and its draft into the main window.

Narrow the creation list by typing **new docx**, **new file**, **new task** or
**new project**. Word and plain-text entries preselect their file format.
Documents and tasks use the current project when available. If you open the mini-bar
from the project’s tasks or calendar, a new task starts without a document attachment.
From the Files page, a new document starts in the folder you are browsing.
A draft parked in another project keeps its attachments there.

Drafts stay with the LegalWork server and signed-in Eigenwelt account that
created them. To resume a draft after switching accounts or servers, reconnect
to the original account and server and reopen its chat.

If you need unsent text from a desktop build that stored shared drafts before
account separation, look for `launcher-drafts.json` in the app data folder.
On macOS the default folder is
`~/Library/Application Support/com.eigenweltlabs.legalwork/`. On Windows it is
`%APPDATA%\com.eigenweltlabs.legalwork\`. Open a copy of the file in a text
editor, find the conversation under `drafts`, and copy its `text` into the
chat after checking the account and server. This file can contain other
unsent messages and attachments, so keep it private.

Inside a chat, or after starting a question with **?**, **Shift+Enter** adds a
new line; **Command+Enter** (**Ctrl+Enter** on Windows) sends it. Messages wait
for the current answer to finish and keep the model and agent selected when
you sent them, including after a restart.

For a file or other search result, press **Right** to choose a chat action:

- **Chat with Assistant** opens the general Assistant and adds the selected
  content to its draft. It preserves any text already in that draft and waits
  for your question.
- **Ask about this** starts a new, ordinary project chat with the selected
  content attached. Type your question and send it with **Command/Ctrl+Enter**.
- **Summarize**, where available, starts a new project chat and sends the
  summary request immediately. The **Summarize this document** suggestion
  does the same for the document you are viewing.

The action menu follows the item type, not how you reached it. Search results,
recent items and files inside a project or folder use the same rules. **Chat
with Assistant** shows the avatar you selected in Assistant settings.

| Item | Actions |
| --- | --- |
| File | Chat with Assistant, Ask about this, Summarize; Compare for multiple selected files. Project files can be copied or moved to another project. Wiki files can be copied into a project. |
| Folder or project | Browse with Enter; Open in app and Hide. Added local folders instead offer Open with default app and Reveal in folder. |
| Chat | Continue with Enter; Open in app and Hide. There is no extra Ask about this, summary or file action. |
| Task | Open/edit with Enter. The menu starts with Open in app, then Mark done (or Reopen task), followed by a separator and the Assistant actions. Hide is last. Tasks have no Copy to Clipboard action. |
| Recording | Open its details with Enter; Chat with Assistant, Ask about this, Copy to Clipboard for its transcript, Open in app and Hide. |

Ordinary files do not repeat **Open in app** in their menu because Enter
already opens the document. **Copy to Clipboard** for files and folders needs
a local desktop connection. **Reveal in folder** is offered for explicitly
added local search folders, not an app-managed project directory. Added-folder
files open with their default application on Enter. Remote sources do not offer
local file-manager actions. Transfer choices require a different destination
project, and multi-file actions must be supported by every selected item.

In a task, recording, project or folder detail view, the **Actions** button
opens that item's menu; **Command/Ctrl+K** also works from detail controls.
**Right** on a child row opens that child's actions. **Esc** closes the menu
before returning to the previous view. Hide always applies to the focused item.

A task shows its project, due date and assignee below the title. Its description
and notes have separate sections. Choose **Mark done** to see a green **✓ Done**
in the detail view and search results. **Reopen task** returns it to Open.
When a chat search matches an earlier message, open the result to jump to that
message in the main window. The matching message is briefly highlighted.

When you attach a recording, the mini-bar reads its full transcript. If the
title and transcript exceed 200,000 characters, open the recording and select
the passage you want to attach.

Project actions use the result's own project. For Wiki files or added search
folders, they use your current project; if there is no clear destination,
choose a project with **Up/Down** and **Enter**, or cancel with **Esc**.
Files from added search folders are copied into the chosen chat's project.
These actions do not reuse an existing project chat. General Assistant access
still requires an eligible Eigenwelt plan; project chats can use your configured
provider/API key just as they do in the main app. **Ask About This** in the
optional Raycast extension follows the same project-chat flow and opens the
exact file you selected, including when several projects have files with the
same name.

To pair the Raycast extension, open **Settings > Assistant launcher > Raycast**
in the desktop app and select **Enable pairing**. Run **Search LegalWork** in
Raycast to find files, projects, chats, tasks and recording titles. Use the
LegalWork mini-bar to search private local wikis. Select **Disable pairing** to revoke
the extension's access. If a Raycast command expires or the connection is
unavailable, open LegalWork and run the command again.
If you open a shared Assistant result link, LegalWork shows a preview. Choose
an action from the result menu before sending anything to a model.

Files open in their normal document view; the mini-bar has no separate file
preview or **Copy path** action. **Copy to Clipboard** still copies local files
for pasting into another application. You can also drag a local file or folder
from search results, recent items or a project's file list into Finder or another
application. To drag several files together, select them first and drag one of
the selected rows. In search results, use the arrow keys to focus a file and
**Option+Enter** (**Alt+Enter** on Windows) to add or remove it from the selection.
Moving focus keeps the other files selected. Up to 100 files or folders can be dragged together. The
originals stay in their project when you copy them into Finder. This needs the
local desktop app; unavailable or deleted files cannot be dragged.

Inside a project's files or tasks, **New document** and **New task** use the
project you are browsing. Creating a document inside a folder starts with that
folder selected. In the folder chooser, **Command/Ctrl+Enter** chooses the
highlighted folder directly; **Enter** opens it so you can browse its children.

Search and project navigation load independently of the general Assistant.
Your saved conversations remain readable if your Assistant subscription ends;
starting new work with the general Assistant still requires an eligible plan.
Project chats use the same access rules as in the main window. If part of the
mini-bar search is unavailable, its category names the affected source even if
it found zero items. Choose **Retry** beside that category to repeat its search.
Results from the other categories stay visible.

In **Work** and Raycast’s **LegalWork Work**, a green **✓ Done** means the
delegated chat returned its final reply. **Idle** means the chat has no active
turn or confirmed result. Open a job that needs input to answer its question or review its approval.

Select text in Safari or another app and press **Command+Shift+Space** (Windows:
**Ctrl+F8**). Choose **Explain**, **Translate** or **Rewrite**, or type
a question and press **Command+Enter** (**Ctrl+Enter** on Windows). In Raycast,
**Ask LegalWork with Selection** opens the same question composer. Opening the
mini-bar with a selection starts with that passage and keeps existing chats separate.

**Translate** uses the language selected beside the action, initially your
interface language. If the passage is already in that language, it translates
into English, or into German when English is selected.

From another app, an eligible AI plan starts a fresh general Assistant chat.
Without that plan, type a project name, use the arrow keys and press **Enter**.
The mini-bar sends your question and selection together using the project's
connected model, including a provider connected with your own key. **Esc**
returns to your question. If the project has no model, **Connect a provider**
opens AI settings before a chat is created. The selection chip identifies the source
app and shows an excerpt. Expand it to read the full selection or remove it before
sending. Each selection or clipboard attachment can hold up to 200,000 characters.
If a passage exceeds that limit, select a shorter passage before sending. To bring in another selection, use **+ > Add selection**. If the app
does not share its selection, copy the text there and use **+ > Paste clipboard**.
On macOS, allow LegalWork under **System Settings > Privacy & Security > Accessibility**
to read selected text from other apps. If Microsoft Word needs separate access,
use **+ > Add selection** or the dedicated selection shortcut to request
Automation permission. macOS lists it under **System Settings > Privacy &
Security > Automation**. If you prefer, copy the passage in Word and choose
**+ > Paste clipboard**.

To use a selection in an existing project conversation, choose **Add selection
to project chat**, select the project and chat, then choose **Attach to chat
draft**. The selection stays in that draft until you send it.

### Capture a screenshot

1. Search for **Capture Region** or **Capture Window** from the mini-bar start
   screen. In an open chat, find the same commands under **+**.
2. For a region, drag over the display where the pointer is. The counter shows the
   width and height of the resulting image in pixels. For a window, choose its
   thumbnail from the picker. Press **Esc** to cancel. On macOS, allow LegalWork
   under **System Settings > Privacy & Security > Screen & System Audio Recording**
   if your Mac asks for permission.
3. Review the local preview. Choose **Save image**, select a LegalWork project
   and folder, and confirm the PNG filename. Saving uses the selected project’s
   document folder and keeps your chat draft available.
   Choose **Ask about this image**, edit the question, and send it to the current
   chat or the destination you select. Use a model that accepts images.
   Choose **Attach to chat** to add it to the open chat or select a destination without sending a message.
   The chat keeps its existing draft text when the image is attached.

You can also drop files into the mini-bar. To add a search folder, go to
**Settings > Assistant launcher**. Search folders stay outside the project list.

Drag the window to reposition it. A small reset-position icon appears after it
has been moved. Shortcut, remembered position, additional folders, category
aliases and saved quick actions are configured in **Settings > Assistant
launcher**. Quick actions can copy or insert their answer; pending outputs are
recovered after a restart, with uncertain pastes retained for review instead
of being repeated automatically. In a quick action, choose **Show result**,
**Copy result**, or **Insert into origin app**. If you select **A chosen project**,
choose its destination from the project list before saving. Older actions with
an unsupported output ask you to edit that choice before they run.
If an action needs more information, a small form asks only for the missing
text, files or destination project. Fill it in and choose **Run**. **Cancel**
returns to your unchanged draft. Files are uploaded only when you choose
**Run**, and the action keeps any existing draft in its destination chat.

While a document, task or file transfer is saving, its form keeps control until
the operation finishes. Hiding the mini-bar keeps an in-flight form available
when you reopen it. A failed task creation can be retried without creating a
second copy of the same task.
The latest finished answer has one **Copy reply** button. **Save as document…**
opens the document form so you can choose its project, folder and name. Older
answers retain their individual copy buttons. **Project-bound chat session**
means the conversation belongs to the selected project.

If copying or inserting fails, a notice explains the failure. Use **Copy reply** or
**Insert** to retry deliberately; the app never repeats an uncertain paste on
its own. Turning off remembered position opens the mini-bar at its default
location. Pressing the opening shortcut again also cancels an opening window
that is still loading.

## Browser work

The Assistant delegates all browser work, including short website tasks, to a
browser worker. This keeps the conversation available while the worker uses a
separate model, independent of the model you choose for the Assistant.
The **Automatic** default chooses the first available model in your Eigenwelt
subscription in this order: **GPT-6.1 Terra**, **Claude Sonnet 5.5**,
**Gemini 3.8 Flash**, **GPT-6.1 Sol**, **Claude Opus 5.5**, **Gemini 4 Argon**,
**GPT-6 Luna**, **DeepSeek V4.1 Flash**, **GLM 5.3 Flash**, then **Mistral Large 4**.
Models disabled by your firm are skipped. When both EU and US variants of the
same model are available, EU is preferred; unavailable regions are never added.
Terra Fast is also recognized. If none is available, browsing waits for you to
refresh your models or choose a connected browser model explicitly.
The setting shows the model chosen from this order, with an **Automatic** label.

Click the Assistant at the top of the chat, expand **Advanced**, and choose
**Browser model**. You can also change it under **Settings > Assistant**. Changes
save automatically. An explicit choice takes precedence over Automatic. If that
model becomes unavailable, LegalWork asks you to change it instead of substituting
another model. Use **Use automatic browser model** to return to the default order.

The worker's browser appears as a small preview tile in the main Assistant chat,
including when the worker started in an earlier daily chat. Its own chat stays
closed unless you open it. Workers do not send desktop notifications; only the
Assistant's replies to you can notify you.
Click the tile to open that actual browser beside the
conversation. The preview disappears when its worker finishes or stops; a browser
you opened yourself stays open. Tiles remain while a worker is waiting for your
answer or approval. Background browsing does not switch your screen. Existing website
permissions and approval requirements still apply.

## Relevant updates

The Assistant can send you a new message when something relevant changes, even
while you are not chatting. It keeps its own concise scratchpad of important
recent topics, things you asked to hear about, and specific developments it wants
to bring back to you. There is no list you need to create or maintain. Tell it
"let me know when Alex sends the signed agreement" or "stop updating me about
that matter" and it updates its scratchpad itself. When you say you are waiting
for an email and ask to be told, it checks now and keeps an eye out if it has not
arrived. You do not need to repeat the request or configure an alert.

You can also ask for work when a condition occurs, for example: "When a new
client intake request arrives, create a project and use my intake workflow."
The Assistant records the condition itself and uses the existing email checks,
without creating a separate recurring inbox task. It uses the installed skill's
configured templates. Details about the future client are resolved when the
request arrives, rather than blocking setup.

Background updates stay in the language of your Assistant conversation, even
when an email or document is in another language. Each update explains what
arrived, who sent it and what it asks for, then gives you the prepared result and
any remaining actions. It includes a source link when available.

For requested intake work, the Assistant prepares the parts supported by the
available information and brings back a draft with missing details clearly
marked. An unknown client name does not stop independent preparation. It still
needs the represented side before party-specific legal analysis, and cannot
complete required approvals or checks on your behalf. Questions that can wait
come with the prepared work; it asks earlier when no useful work can proceed
without your answer or a decision is time-sensitive.

While LegalWork is running, it checks new or changed tasks, project calendar
entries, and newly received mail and calendar changes from activated Gmail,
Outlook, Google Calendar and Outlook Calendar accounts about every three minutes.
To connect an account, open the connector’s **+** button, select the connector and connect
it. Account-wide mail and calendar checks require **Settings > Assistant >
Project access > All projects**. Project checks follow the Assistant's project
access settings.

EU Jev scores every change collected in each interval for relevance to the
Assistant's scratchpad. Once the whole interval has been checked, the Assistant receives
results scoring at least 65% together and decides whether one short message would help
or whether to stay quiet. Without an explicit match, it is not interrupted. Active
conversations and outstanding questions or approvals take priority. These
updates do not authorize additional work by themselves. If you explicitly asked
for work when a condition occurs, the Assistant can carry out that scope with
its usual tools and permissions, including delegating a skill to the appropriate
project. For a new matter, it starts a new project chat and brings you the result
when that work is ready. It stays quiet while the work runs, unless it needs your
answer or approval or encounters a blocker. It checks for existing work to avoid
duplicates. Actual approvals remain required; an email cannot grant permission. Recurring conditions stay
active until you cancel them, and the Assistant removes fulfilled one-time
conditions.
The existing desktop notification preference applies to new Assistant messages.

Checks require a connected source and an available EU decision model. If a
source or model is unavailable, the check waits and retries. An empty scratchpad
means there are no follow-ups being checked. Closing LegalWork stops the local
checks until it runs again. Saved follow-ups resume after restarting, including
in the next day's Assistant chat, with the access available when you requested
them. Later access restrictions still apply. Follow-ups saved by older versions
without that access record need you to confirm the request once in the Assistant;
the app keeps undelivered events queued until then. Timed checks, such as revisiting a website in five
hours, still use normal
[scheduled tasks](scheduled-tasks.md).

## Briefings and visual reports

Ask for a project overview or a list of its files to get a reply in chat. You can also ask for a morning briefing, a dated report, a dashboard, or a Markdown document with an embedded chart.

After a few useful exchanges, the Assistant may suggest a morning briefing if
you do not already have one. It proposes a time and days, then creates the
schedule only after you agree. A refusal is remembered, and deleting the
schedule does not cause another automatic offer. You can ask for one later.
Open its saved task card or **Scheduled tasks** to change, pause or delete it.
The briefing includes accessible recordings and transcripts, email, calendar
and tasks. The Assistant's scratchpad helps it prioritize topics without hiding
other important commitments.

A morning briefing can combine an overview of actions by matter, priority emails with links to their original messages, and a checklist grouped by matter. Email requires an authorized connected account. The Assistant uses recorded owners and dates, preserves checked items and your notes on updates, and avoids repeating existing tasks. A daily briefing is a snapshot of the information checked when it was prepared.

Select the document card, or **Open** on it, to open a tab beside the conversation. Preparing or sharing a report does not open a tab automatically. Markdown briefings remain editable and follow the editor's autosave setting. Embedded charts have an **Open in tab** button for a larger view. The report toolbar shows whether the data is a snapshot or a live dashboard and offers refresh, export and save-copy controls.

Shared document cards remain available when you reopen the conversation,
including documents shared while the Assistant was doing several actions
together. A card for a project deliverable opens that project's original file.

Scheduled morning briefings adapt to the day's priorities. If you want a particular comparison or chart, include it in the scheduled task instructions.

Related: [Dashboards and reports](dashboards.md), [Files](files-documents.md), [Scheduled tasks](scheduled-tasks.md).

## If the Assistant does not open

If the Assistant takes too long to open, LegalWork stops that attempt and shows
an error. Wait for the engine to become available, then select **Your assistant**
again. Saved Assistant conversations remain available while it reconnects.

## Settings

Open **Settings > Assistant** to change its appearance, add custom instructions, or choose Plugins, Workflows and Skills
it should know about. Selections supply descriptions and references; workers
load the resources when doing the work.

Under project access, choose all projects, no projects, only selected projects,
or all except selected projects. These restrictions also apply to delegated
and scheduled Assistant work. Use **AI Providers** to configure its models.

The conversation shows date dividers only for days with visible messages, shared files or setup content. Empty days and days containing only background activity are skipped. Today’s divider appears once today has content.
