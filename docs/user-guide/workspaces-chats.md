# Workspaces and chats

Open in LegalWork: [Home](legalwork://app/home), [Projects](legalwork://app/projects).

## Folders and workspaces

A project ties conversations, files and agent execution together. Select it through **Projects** or the project sidebar. Create a project with your own folder, or let LegalWork create one. Selecting another project changes the context used for new work.

Open a project page from the sidebar, then choose **Open as a tab** in the window title bar to keep it open in your workspace. If you are viewing an individual tabular review, the action opens that review directly.

LegalWork keeps each project's `.opencode` and `.legalwork` folders together in a private local project home. On macOS this is `~/Library/Application Support/com.eigenweltlabs.legalwork/Projects/<project-id>/`; on Windows it is `%LOCALAPPDATA%\com.eigenweltlabs.legalwork\Projects\<project-id>\`. Development installations have their own `.dev` location. These folders include the project's engine settings, saved attachments, working copies and review data.

When you choose an existing folder, your documents stay there. LegalWork remembers that folder separately and shows it in Memory Drive. During upgrade, LegalWork first completes the OpenCode history upgrade. It then moves only `.opencode` and `.legalwork` to the local home; ordinary documents in Documents, cloud folders and network drives stay in place. Existing project and chat identities are kept. The migration verifies copied files and saved chat locations before retiring the old hidden folders, and retains local recovery copies. Retired source snapshots use the `.legalwork-migrated` suffix so another computer upgrading the same shared folder can still recover its original project data. LegalWork runs from the new local home. If the initial copy cannot finish, LegalWork preserves the source and retries when it becomes available. A source changed after cutover is preserved instead of removed. Completed local projects do not contact the source drive during startup.

For a new project without a chosen folder, documents go in the local project's `files` subfolder. There is no separate action to move existing documents into LegalWork. A disconnected document folder prevents reading or saving those documents; already migrated engine data and saved local attachments remain available.

Queued messages and interrupted work stay waiting while saved chats move. The Personal Assistant keeps its existing daily conversation and pending follow-ups until that project's chat migration finishes. Reconnecting an unavailable source lets migration retry.

The agent has access to its local project home and the connected document folder. Additional folders still use **Settings > Permissions** and the existing chat approval controls. Choosing a content folder does not grant access to its parent or neighboring projects. With sandboxing enabled, the local project home is `/workspace` and the connected document folder is shared separately; in normal host mode, tools use their real paths.

The agent receives both folder locations. Its native file tools follow OpenCode's normal rules: relative paths start in the local project home, and the agent uses explicit paths for connected documents. Memory Drive continues to show the document folder. For commands that work on documents, the agent can select that folder as the command's working directory.

Root project instructions and skills in the document folder remain available. Keep editable `AGENTS.md` and `Skills/` in that folder. For instructions in a subfolder of an external connected folder, ask the agent to read that `AGENTS.md` file explicitly. OpenCode configuration inside `.opencode` moves with the engine files. Root-level `opencode.json` and `opencode.jsonc` stay in the document folder and are not copied into the local home; the engine does not automatically load configuration left at an external document root. Existing file restrictions continue to apply to connected documents. Browser downloads appear in the document folder's `Downloads` folder, including downloads transferred from a browser attached to another LegalWork server.

An unavailable synced document folder is not an empty project. LegalWork retains local work while it cannot check the connected folder. Reconnect it before removing the copy normally, or explicitly choose to discard local changes. Recovery of a retained project home uses its saved document-folder association.

On Windows, you can select a project folder through a mapped drive, such as `P:`, or its network location. LegalWork recognizes both locations as the same folder. When project folders are nested, project actions and instructions use the nearest containing project.

Workspace settings include authorized folders. Global settings include model providers and the shared skill library. A remote worker may have different files, credentials, models and permissions from your local computer. Check the selected workspace before diagnosing missing files or tools.

In a project, choose **+ > New Chat** in the workspace tab bar to start a chat in the open project. **Project details** (the icon at the top of the project's right edge) lists the project's matters and clients; select one to open it in Back Office. See [Projects and sharing](projects-sharing.md). Sharing a project through the firm is different from the remote-worker connection described below.

Right-click a project in the sidebar to pin it, rename it or open it in another window. Choose **Remove project** and confirm to take a project out of the sidebar. The project shows **Removing…** with a loading indicator while the server responds. Its actions and data loading pause during removal, and the row disappears when the server confirms it. If removal fails, the project remains available and LegalWork reports the failed removal. Its saved chats and files on disk remain preserved. A workspace export is not a backup of every cloud account, secret or remote source.

## Conversations

Click a project, also a pinned one, to return to its tabs as you left them. A project without open tabs shows a chat box, as **Home** does. When you send your first message, the chat opens in a tab. Hover over a project or focus it with the keyboard and click the pen icon (**New Chat**) to start a new chat in it, or the list icon (**All chats**) to open a tab with all of its chats. Click the folder icon to show or hide its chats. If the project has no active chats, choose **New Chat** under its name to start one there.

At the bottom of a project chat, LegalWork follows the reply as it arrives. Scroll up to read an earlier message. The chat holds your place while the assistant continues writing. Scroll back to the bottom or choose **Jump to latest** to follow the reply again.

Long conversations load older messages automatically as you scroll up. LegalWork keeps only nearby messages loaded to limit memory use. The rest stay saved and load again when you scroll back.

In a project, **Chat** at the top of the chat sidebar starts a new chat in its own tab, as **+ > New Chat** in the tab bar does. The new chat shows suggestions such as **Start a tabular review**, **Redline a contract** and **Summarize documents**. Choose one, or type your message and press **Enter**. Outside a project, **Chat** opens **New Chat**, where you choose a project or create one. The Assistant conversation stays available. **Cmd/Ctrl+N** does the same.

Open **Home** with the house icon at the top of the navigation rail. It shows **Hello. Let’s get to work.** and a message box. **Home** selects the project you most recently worked in for new messages. Visiting the Personal Assistant or Wiki keeps that project remembered. Use the project picker below the composer to choose another project or explicitly send a message to your Assistant. The message box on **Home** is the same as in a new chat, with files, `@` references, slash commands, the plug menu and the model selector; sending starts the chat. If the remembered project is no longer available, Home selects an available project; with no projects, it uses the Assistant.

Ask “What is in this project?” or “Which files are here?” to get an answer directly in chat. The agent can look up the project’s files, notes, tasks, recordings and chats and summarize what it finds.

In project chats, the agent is asked to explain its plan before using tools and update you every 8–10 tool calls. Each update should be one short sentence, two at most. Work continues without a reply.

The composer accepts a task, file attachments, `@` references and available slash commands. The model selector applies to the conversation. The assistant may ask a question or request permission while working; answer in the supplied controls. You can stop an active response and send a follow-up. Queued messages wait for the running work to reach the next opportunity to handle them. Stopping also cancels document requests that are still waiting to run. An edit already applied may finish saving; Stop does not undo that edit.

After a reply, the current chat model can suggest a short follow-up in the empty message box. Press **Tab** to put the suggestion into your draft, then edit or send it. A suggestion can appear when you clear the draft, even if it arrived while you were typing. Sending a message or pressing **Esc** on a visible suggestion dismisses it.

To stop these suggestions, open **Settings > Customization** and turn off **Suggest follow-up messages** under **Model**. Each suggestion is one extra request to the chat model, so turning it off also saves that usage. Your firm's administrator can set this on the Model API platform under **Default settings > Customization > Follow-up suggestions**: as a starting value you can change, or locked for everyone. A locked setting shows a note from your firm under the switch.

Questions appear above the composer with numbered choices. Click once to select a choice, or select several when multiple answers are allowed; selected answers have a highlighted border. Use the arrow keys to move through single-choice answers. If **Or type a custom answer** appears, you can enter your own response there. For a single question, double-click a choice, choose **Send** or press Enter in the response field to send your answer.

When the assistant asks several questions together, LegalWork shows one at a time with a counter such as **1 / 3**. Use **Next** and **Back** to navigate; selections and typed answers stay available when you return to a step. Double-click a choice, or press Enter in the response field, to continue to the next question. On the final question, double-click or choose **Send** to send all answers together. Required answers and field constraints are checked before advancing. Longer questions scroll while the navigation stays visible.

Choose **Skip** or the **Close** (×) button to decline the question request without sending an answer, including all its steps and questions from subagents. If cancellation fails, the question stays available so you can retry.

A background refresh keeps the current chat ready for typing, Run and Dictate. Opening a different chat still waits for that chat to load.

If a background project refresh fails, check the affected project in the sidebar for its connection or loading error. These background errors do not add a warning above your conversation. A failed message or agent response still shows its own error in the chat.

In an idle project, wiki or Assistant chat, a normal message appears immediately while LegalWork confirms delivery. Confirmation updates that same message. If sending fails, the local message is removed and your draft remains available to retry.

If the assistant's reply ends in an error and the queue is empty, send your next message as usual. If messages were already waiting when the reply failed, review them above the composer and choose **Resume queue** when you're ready to send them in order.

When the connection drops or the model provider is busy or unavailable, LegalWork tries again automatically. A card in the chat names the problem, counts down to the next attempt and shows the attempt number. You do not need to do anything while it waits. If the reply then continues, automatically or after you choose **Retry**, the problem shrinks to a short note such as **Connection lost. The reply continued.**

If the reply cannot continue, for example because the automatic attempts ran out, a card stays with a short explanation and **Retry**. **Retry** continues the same request; your message is not sent again. Where another step fixes the cause, the card also offers a button for it:

| Card | What to do |
| --- | --- |
| **Connection lost**, **The AI provider is not responding** | Check your internet connection if needed, then choose **Retry**. |
| **The model is busy** | Choose **Retry** to try the same model again, or **Choose model** to switch to another model and then send your request again. |
| **The model declined to answer** | The provider's safety filter stopped the answer. Choose **Choose model** to switch models, or rephrase your request. LegalWork does not retry blocked answers automatically. |
| **This model is not available** | Choose **Choose model** and pick another model, then send your request again. |
| **Sign-in with the AI provider failed**, **Usage limit reached** | Choose **Open AI Providers** to reconnect the provider or check its plan, then choose **Retry**. You can also choose another model. |
| **Your Eigenwelt sign-in has expired** | Choose **Open Account** and sign in to Eigenwelt again, then choose **Retry**. |
| **The model took too long**, **The model rejected the request**, **The answer could not be read** | Choose **Retry**. If it fails again, send your request again, rephrased or split into smaller steps. |

**Choose model** appears only in chats where you can change the model. Click a card, or the short note of an error the reply continued from, to see the provider's original error message, for example when contacting support. Click it again to hide the message. Only the most recent failure offers buttons.

### Steer with a queued message

While a chat is working, pressing Enter or **Send** steers it: the agent receives your message at the next model step, without stopping the current task. To wait until the task finishes instead, press Cmd+Enter on a Mac or Ctrl+Enter on Windows (or hold that key while clicking **Send**). The message then stays in the editable queue above the composer. Slash commands and messages you edit in the queue always wait their turn. To have a queued message considered sooner, choose **Steer** beside it. The agent receives it at the next model step, without stopping the current task or cancelling its tools. If the task has just finished, the message becomes the next input instead.

Steer keeps the active chat's model and agent, even if you selected different ones when saving that queued message. Its attachments, references and context are included. Other queued messages keep their order. You can Steer one message while the queue is paused; the rest remain paused.

Once accepted, your message appears in the conversation immediately, even while a tool is still finishing. The agent incorporates it at the next model step.

Steer is available for ordinary prompts, including prompts with attachments. Shell and slash commands cannot be steered. Finish or cancel editing before steering. Messages reserved for editing in another window, sending, or awaiting delivery confirmation cannot be steered again. If delivery is uncertain, LegalWork keeps the message and checks the engine automatically. Do not send another copy. A definite failure displays its reason and leaves the draft available to edit or retry.

If a message is rejected, its draft stays available with the reason. An unconfirmed delivery can already have reached the engine; inspect the chat before resuming it. Assistant follow-ups pause after a definite rejection or three unsuccessful delivery checks. Resume them explicitly after resolving the cause.

A clock at the end of a conversation title marks a scheduled chat. Hover over the conversation or focus it with the keyboard to pin or archive it. Open the three-dot menu to rename, pin, archive or delete the conversation. Archiving keeps the chat available to restore. Sidebar groups organize conversations, and moving a chat into a group does not move its underlying documents. Search can locate earlier chats by title or message text. Opening a previous chat is the way to resume its context; a new chat is not an assurance that the assistant remembers every prior conversation.

While the assistant works, you can follow its updates and expand each group of actions. Once it answers, the final reply stays visible. Select **Worked for…** above the reply to see the earlier updates and action groups. Each group starts closed. Select a group to see its actions and intermediate results. Closing and reopening **Worked for…** keeps the groups you opened expanded. If timing is unavailable, the row says **Work details**. Copying the reply copies only the final answer.

Stopped runs and chat errors stay visible. **Worked for…** shows how many actions failed and flags declined permissions. Expand it and select an action group to check which step failed. Scrolling up lets you read earlier messages without status updates pulling you back to the bottom.

Email and calendar drafts, review cards, calculations, dashboard previews and files stay visible with the final reply, even after you reopen the chat. You can edit a draft without expanding **Worked for…**. When the assistant starts a subagent, select its progress row to open the child chat. Filed tasks and LegalMemory sources stay with the final answer.

Chat tabs and the **Chats** overview show the same indicators as the sidebar: a spinner while the assistant works, a pulsing amber dot when it needs your approval or answer, a red dot after an error, and a blue dot for an unread reply. Select a project's **Chats** to see these indicators beside its conversations. Browsing the overview keeps unread replies marked; open the chat to read the reply and clear its blue dot. Leaving its tab open in the background does not mark it read.

The command palette searches available navigation/actions. File/document tabs keep artifacts beside chat, and the terminal runs commands on the computer running LegalWork. Click the X on a chat tab once to close its view. You can reopen the chat from **Chats**. A tab being open does not establish that its unsaved edits are already on disk. When a tool asks for permission or the assistant presents a question, respond in that control; stopping the response does not undo completed file changes.

When asking what was said previously, name the chat or topic and let the assistant read the returned transcript. A chat transcript is a record of that discussion, not independent evidence about a matter. For current matter facts, use the connected source documents.

### Find in chat

Press **Ctrl+F** on Windows or Linux, or **Cmd+F** on Mac, and type a word or phrase. LegalWork highlights matches in your prompts and the assistant’s replies. The number shows which match you’re viewing and how many were found. In a long chat the count updates while earlier messages load. If loading fails, choose **Retry**.

Press **Enter** or **↓** for the next match and **Shift+Enter** or **↑** for the previous one. **Esc** closes the search and keeps your place. Select **Jump to latest** to follow new replies again.

To search across chats, press **Cmd/Ctrl+Shift+F**. Choose a result with a message excerpt to jump to the matching passage. If the words are far apart, LegalWork highlights one of them to show where to start reading. Edit the search box to find an exact word or phrase in the chat. A title match opens the chat without selecting a passage.

When two or more prompts are loaded, the small lines along the left edge of the chat let you browse them. The highlighted lines show which prompts are in view. If a long reply fills the screen, its prompt stays highlighted.

Hover over a line to preview the prompt and reply. Click to jump there. The preview stays open while you move along the lines. With the keyboard, use **↑** and **↓** to preview adjacent prompts and **Enter** to jump. Scroll up in the conversation to bring earlier prompts into view.

## Amounts and formulas in answers

Answers display mathematical formulas and monetary calculations with their formatting, including euro amounts. This also applies when you reopen an earlier chat. Plain prices and examples inside code blocks keep their original text. A formula may appear as text while the assistant is still writing it and becomes formatted when it is complete. Wide formulas scroll horizontally within the answer.

## Connected services

Browser pages opened by the agent stay in the chat's preview tiles while it works. Each browser tile refreshes after a new page becomes ready, when loading finishes, and after navigation within a page. On a slow connection, the preview can show a partially loaded page before the completed page arrives. Screenshots taken by the agent also update the tile. Before the first image is available, the tile shows the page title and a browser icon. Opening or switching between those pages does not change the tab you are viewing. Click a preview tile to open that browser beside the conversation. Closing that large browser tab returns it to its preview, including after the agent finishes; the same page remains available to the agent. Use **Close browser tab** on the small preview to close the page itself. While the agent's turn is running, the tile hides immediately and the page closes when the turn finishes. Closing a page keeps the chat and stored website cookies, but discards that page's unsaved state. Links that request a new foreground tab from a browser you have opened appear in the same pane's tab strip. Pages opened by an agent in the background stay in preview tiles.

When a browser task needs a login that is not saved, the assistant can show a **Sign-in details needed** card inline in the conversation. Enter the credentials there and choose **Save and continue**, or choose **Cancel** to stop the login attempt. The password is saved directly to the device vault and is not sent as chat text or an agent form answer. See [browser passwords](settings-privacy.md#browser-passwords) for saving, reuse and management.

After the agent finishes, background browser pages and their preview tiles stay available for 15 minutes without activity. Starting another task or interacting with the browser restarts this time. Pages stay open while the agent is working or waiting for your input, and large browser tabs you have opened stay open until you return them to preview. After the inactivity period, LegalWork releases background pages and removes their previews. The agent can reopen their saved URLs with the stored website cookies; this reloads the page and does not restore unsaved forms or other temporary page state. Save changes on the website before leaving a page in preview.

Reloading the LegalWork window keeps its browser pages and text you have entered open. Closing the app can still discard unsaved website changes; save those changes on the website before quitting.

Connect cloud storage and other services through **App library > Integrations**. Their account permissions apply separately from local folder permissions. A separately operated LegalWork server uses its own URL and access token and must remain reachable; its credentials and files belong to that server. Adding a remote agent as a workspace is no longer supported. Treat connection tokens as credentials.

## Navigating workspace tabs

When the tabs no longer fit, point at the tab bar and roll the mouse wheel down to see tabs to the right or up to see tabs to the left. You can also use the arrows at either end or swipe sideways on a trackpad. Scrolling keeps the current tab open and selected.

## Keyboard shortcuts

To switch workspace tabs, press **Cmd+1** through **Cmd+8** on macOS (**Ctrl+1** through **Ctrl+8** on Windows/Linux) to select the first through eighth tab from left to right. **Cmd/Ctrl+9** selects the last tab, even when more than nine tabs are open. If that numbered tab does not exist, the current tab stays selected. After you reorder tabs, the shortcuts follow their new order.

In a split workspace, click a tab or its content first; the shortcut switches tabs in that pane. These shortcuts also work while typing in a chat or document, or using the built-in browser. In the desktop app, you can also choose **View > Select Tab > Tab 1–8** or **Last Tab**. **Ctrl+Tab** and **Ctrl+Shift+Tab** cycle forward and backward through the current pane's tabs.

Use Command on macOS and Control elsewhere. In the chat shell: `Cmd/Ctrl+K` opens the command palette, `Cmd/Ctrl+F` finds text in the active chat, `Cmd/Ctrl+Shift+F` searches chats, `Cmd/Ctrl+J` toggles the terminal, and `Cmd/Ctrl+T` / `Cmd/Ctrl+Shift+T` moves between chat tabs. `Cmd/Ctrl+N` opens **Home** for a new chat when focus is not inside an editable field. These shortcuts are context-dependent; they are not Office shortcuts.

Related: [Tasks](tasks-intake.md), [Files](files-documents.md), [Troubleshooting](troubleshooting.md).

## Older chats after an update

The first v2 start imports chat history into the new engine and saves verified attachment references, scheduled-message details and chat permission rules in current app storage. The original v1 copy is retained for recovery. Normal chat use then reads the current storage.

An older unfinished Undo is restored only when its original state can be verified. Unsupported partial or file Undo stays blocked with a recovery message. Missing or damaged migration data also blocks execution instead of silently dropping the saved restrictions. Keep the recovery copies and contact support when this happens; deleting app data can remove chats, tasks, schedules and settings.

## Requests with many images

Images keep their original detail when sent to the model. A chat with several large images can exceed the model service's limit for one request even when it is below the token limit. If LegalWork reports that the request contains too much data, use **Revert** on the message before those attachments, or choose **New Chat** and send fewer attachments at once. Compacting text does not reliably remove recent images. Your saved files remain available.

If an assistant calls a tool with invalid arguments, LegalWork gives it correction instructions using the tool's input rules and validation details. This applies to Word, built-in tools, saved-output tools and MCP tools that report invalid parameters. After three identical invalid calls, it receives a stronger warning and can change its approach or explain what information is missing. LegalWork stops that run only if it keeps making the same invalid call for three further assistant steps without progress. Before the final attempt, the assistant receives an explicit warning that another identical validation failure will stop the run. With one call per step, this final warning follows the fifth failure and the sixth failure stops the run. Parallel calls in one step count as one recovery attempt. Permission denials, timeouts and service errors do not count as invalid arguments. The guidance goes to the assistant with its tool result; it is not a separate desktop notification. If LegalWork stops the run, the chat explains that the assistant kept repeating an action with invalid input after a warning. This explanation remains when you reopen the chat. Send a follow-up message to try another approach. Pressing **Stop** yourself still shows **Stopped**. A failed child task can be inspected in the chat before trying again.
