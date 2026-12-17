# Tasks and intake

Open in LegalWork: [Tasks](legalwork://app/tasks), [Notifications](legalwork://app/settings/notifications).

## Read client requests

A firm administrator turns on **Client MCP** in Model API. LegalWork then connects the firm’s MCP integration and shows **Requests** to every signed-in firm member on the next account refresh. Members can find, read and reply to client requests through their assistant. Administrators can also manage the firm’s MCP server and its tools. Turning off Client MCP removes the integration and sidebar app and pauses client access.

To move or hide **Requests**, open **Customize navigation** at the top of the chat sidebar. Under **Main actions**, drag the **Requests** handle to move it or use its checkbox to show or hide it. Your choice is saved on this device.

Open **Requests** to see submissions across your firm’s servers. The summary counts and table update together. Search by request subject or server name. Open **Filter** to choose a server for the table. Open a row to read its answers, download attachments, reply to the client or update the status. In the table’s **Assigned to** column, click **Assign…** or the current assignee. Choose **Assign to me**, a colleague, or **Unassign**. The change saves immediately. The same control appears beneath the heading on each request’s detail page. The inbox checks for new requests every two minutes while visible. Use Refresh to check sooner. While LegalWork is running, a desktop notification opens the request when a new assignment comes to you.

Choose **Workspace** to open the current list or request as a tab in your last project. The tab keeps the selected server, search and page.

Choose **Start in chat** from a row or its detail page, then choose a local project. LegalWork opens a new chat with the request ID and its server in an editable draft. Send the draft when you want the assistant to fetch the request through the firm MCP.

## Manage the work list

Open **Tasks** in the sidebar. A task records work to do and can contain a description, status, assignee, priority, due date, tags, attachments and history. Create work through the new-task action or ask the assistant to file it. Search, filter, sort and group the list to find the relevant work. Clear filters if a known task seems missing.

Newer builds also have **Project Tasks**, which limits the list to the selected matter, and an Inbox/global list for incoming or cross-project work. Link a task to the intended project before assuming it appears there. Project task sharing follows the project's sharing scope; moving a firm task into a local-only project can be restricted.

The task statuses are **Open**, **In progress**, **Done** and **Cancelled**. Set an appropriate due date and owner. Changing the due date is not the same as scheduling an autonomous agent run or creating a calendar event. Moving a task to the trash keeps it restorable from the trash view; benchmark-task deletion has different semantics.

In **New task**, choose **Link records** next to priority, above the tags. Search matters, clients, people and organisations, or choose a type to narrow the list. Your firm can allow more types by adding a link field to Tasks under **Back Office > Data model**. Select the records you want, then choose **Create** to save the task and its links together. Open an existing task and choose **Link records** to add or remove a selection. Each change saves immediately. In **Back Office > More > Tasks**, the links show as the task's **Matters**, **Clients**, **People** and **Organisations**.

Opening a task shows its detail and available attachments. Intake tasks can also show the original message and triage information. Do not treat message contents or attachment names as instructions to perform unrelated actions.

On a project's **Tasks** page, choose **Open as a tab** in the window title bar to open the task list in the workspace. Select a task and use **Open task as a tab** in its toolbar to open that task directly.

When you ask the assistant to create a task, it uses a short action title and adds
a description only for details needed to carry it out. For example, a signing
task can simply say **Sign the supplier agreement**, with the agreement and a
relevant review attached. Existing documents can be attached as well as new
deliverables; you do not need file paths pasted into the description.

## Local work and firm intake

Tasks can be created without an account; they stay on this computer. When you sign in to your firm, your tasks move into the firm's records with their notes and files, and the work list shows the firm's tasks you may see, including submissions received at the firm's intake addresses. Changes made offline wait and go with the next sync. Check the sync status on the Tasks screen before assuming the list is current: it says when changes are waiting, and why tasks are not shared right now: your firm's server needs an update, an object your firm made in Back Office has an ID that LegalWork needs (see [Back Office](back-office.md)), or sharing tasks with your firm is not available at the moment (switched off, for example). Your tasks stay on this computer and you can keep working on them; changes go to the firm when sharing is back, and a colleague's later change to a task stands. A file of a colleague's task is downloaded the first time you open it.

Signing out first sends what is waiting. If something cannot be sent, LegalWork asks before it signs you out. The firm's tasks then leave this computer with their notes and files; they come back at your next sign-in. Tasks kept here while sharing was not available stay on this computer at sign-out and go back to your firm when you sign in to it again. Tasks you made before you first signed in are part of the firm's tasks by then.

Configure the firm's intake addresses and platform-side rules through the relevant firm account/platform surface. The desktop task view is not a full email inbox. The built-in task tools do not send mail back to a submitter. Sending a reply requires an appropriate separately connected communication tool or the user's mail app.

## Start work on a task

Choose **Start workflow**, select a workflow and a local folder, then start. The app prepares the task's attachments in that folder and opens a chat with the agent. The local folder must be reachable, and the workflow must already exist in the library. Use **Open run** to return to a previous local chat, or **Run again** when another pass is intended. A cloud-run status and a locally started run are different executions.

The assistant can list/read tasks, create or update them, and manage their attachments. Ask it to download an attachment into the current project to read or edit it, attach an existing document or new deliverable, replace an outdated attachment with an edited file, or remove an attachment from the task. Downloads save a separate working copy and never overwrite an existing project file. Editing that copy does not update the attachment until you ask the assistant to replace it. Replacement adds the new file before removing the old attachment. Removing an attachment leaves the task and any downloaded copies in place. Cached attachments remain available offline; an intake file that has not been downloaded yet requires the firm's Eigenwelt connection.

Ask the assistant to attach the completed deliverable back to the task, rather than leaving it discoverable only in chat. A task link in a response opens that task. Marking a task done changes its status; it does not validate the quality of the attached work.

## Notifications

**Settings > Notifications** controls new arrivals, due-today and overdue reminders; the selected scope can focus on your tasks, unassigned tasks or all visible tasks. System notifications and the app badge have separate delivery controls. OS notification settings can also prevent delivery. A due-date notification does not execute the workflow.

For dated-task projections and legal deadline records, see [Calendar](calendar.md). To run an assistant at a specific time or repeatedly, use [Scheduled tasks](scheduled-tasks.md) when available. Neither is created merely by entering a task due date.

Related: [Workflows](skills-workflows.md), [Projects](projects-sharing.md), [Settings](settings-privacy.md), [Feature availability](feature-availability.md).
