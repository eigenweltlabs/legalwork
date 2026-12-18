# Getting started

Open in LegalWork: [Home](legalwork://app/home), [Account](legalwork://app/settings/account), [AI Providers](legalwork://app/settings/ai).

## Set up the app

1. Install and open the desktop app for your operating system. On macOS, move LegalWork to Applications before launching it. Keep the installed app in a stable location so OS permission grants keep working.
2. Sign in with Eigenwelt or connect your own model provider. Enter credentials only in the connection form.
3. On **Connect email and calendars**, choose **Connect** beside Gmail, Outlook Email, Google Calendar or Outlook Calendar. After sign-in the dialog closes and the list shows **Connected**. Connecting Outlook Email here also activates Outlook Calendar if your firm allows it. For a saved Microsoft account, choose **Activate** beside an inactive service. Gmail and Google Calendar each require sign-in. Select **Continue** to move on.
4. On **Connect your files**, choose a detected drive or sync folder, or connect Google Drive, OneDrive or SharePoint. **Other storage and folders** includes network shares and additional storage services. S3 storage provided by your firm appears in **Files** after setup. Agents in every chat can use connected storage with your permissions. Select **Continue**. You can also add connections later under **Settings > Integrations**.
5. If LegalWork detects supported Microsoft Office apps, install the add-ins you want or skip this step. The [last step](#create-your-first-project) lets you create a project or skip to **Home**.
6. Open **More apps** (the three dots) to open **Projects**, **Recorder** or **Wiki**. You can [create a project](projects-sharing.md#create-and-set-up-a-project) there at any time. Recorder guides you through audio setup when needed. Wiki offers [research database logins](integrations.md#research-databases). Use the pin beside an app to keep it in the [sidebar](apps.md).
7. Choose a project for matter work. You can review approval and sandbox settings in **Settings > Tool Permissions**. Your firm's policies apply automatically.
8. Choose **New Chat**, select an available model, and state the task. Attach a file or mention a workspace file with `@`. For example: "Read this agreement and identify the termination provisions, citing the clauses."
9. Review the assistant's output and any permission request. Open output file links in the document panel. A chat response is not proof that a file was saved: check the named output and any tool errors.

Opening a project does not require a separate setup approval. LegalWork loads the project's settings and available tools automatically. Firm policies, allowed folders and permissions for individual actions still apply. Install skills, workflows and connectors through LegalWork, and manage access in Settings.

In **Settings > Account**, sign-in finishes after the browser connection has been saved in the app. Your firm's models reach the model picker a few seconds later. If a notification then says **Failed to reload the engine**, select **Reload now**. LegalWork immediately checks for projects shared with you; their documents download in the background. Select **Sign out** to leave your Eigenwelt account. LegalWork stops background downloads and uploads pending firm changes once, without downloading new projects or documents. If changes cannot be uploaded, sign-out stops so you can retry without losing them. Downloaded project copies are removed when LegalWork can verify that it created their folders. Older copies without that record disappear from the app, but their document folders and saved local project data are preserved. Projects you created or connected yourself stay on your computer. Wait for the account screen to finish; refreshing the app or starting sign-in again does not cancel an account change already in progress.

When your firm is offered an infrastructure-region choice during Eigenwelt onboarding, an administrator chooses **European Union** (Scaleway) or **United States** (Google Cloud) once for the whole firm. Invited members use the firm's existing choice. Existing firms are assigned by the Eigenwelt team. A region change needs a coordinated migration; choosing another model does not move your firm's data.

After browser sign-in, LegalWork saves the firm's deployment with the account and uses it for firm features, storage, account refresh and model access. Sign in with the intended firm when switching accounts. Model inference regions are configured separately on the Eigenwelt platform. Clerk remains the shared sign-in service. External model and connector providers have their own hosting arrangements.

Existing Eigenwelt sign-ins switch to the firm's assigned regional connection automatically after a successful account refresh. You do not need to sign out or choose the region again. Local drafts and connector connections stay with the same account. If you are offline, LegalWork keeps the saved connection and retries when it can reach the service. **Settings > Account** then shows **Offline** with your last known plan and usage; you stay signed in. When your computer reports that the network is back, LegalWork reconnects within a few seconds. Opening **Settings > Account**, pressing **Try again** there, or sending a message also tries at once. Otherwise LegalWork tries again after 10 seconds, then waits longer between attempts, at most a minute.

## Create your first project

On the last setup screen, choose a matter to create a project in one click. LegalWork links the project to the matching client and matter in **Back Office**. It creates missing records when you create the project. If you provide both names, the matter belongs to that client. A matter with the same name for another client stays separate. You can open linked records from the project's **Project details** sidebar.

If your firm automatically creates a project for each new matter, setup uses that project. Choosing an existing matter creates an additional project for it.

Viewing suggestions or skipping this step creates no records. New entries require Back Office editing permission. If several records match, create the project with just its name and link the right records in **Project details > ⋯ > Edit project**.

Choose **Create your own project** to enter a name yourself. Client and matter are optional. While **Finding projects** is visible, you can start your own project or skip ahead. The first suggestions appear as soon as they are ready. If none are found, the form opens automatically. Your edits stay in place if more suggestions arrive. Choose **Skip** to go straight to Home. You can create a project later using **Project** in the chat sidebar.

If your Eigenwelt subscription includes Luna and prompt suggestions are enabled, LegalWork looks for external client matters in the background as soon as you connect a supported account. It checks subject lines and filenames for matching matter references. Luna can receive up to 25 complete Gmail or Outlook conversations, including recent threads you’ve replied to, and the names of up to 25 recently edited files from Google Drive, OneDrive or SharePoint. LegalWork skips incomplete and oversized threads, excludes attachments and file contents, and never scans local folders for suggestions.

Creating the project opens a new chat in its workspace. With **Display task suggestions** turned on in **Settings > Customization**, Luna can write up to three suggestions in your app language. For a suggested matter, Luna uses the same conversations or cloud filenames. For a project you name yourself, Luna receives only the project, client and matter names you submit. Select a suggestion to put the full request in the chat box for review. If Luna has no suggestions, you can start typing right away.

Choose a suggestion to put the request in the chat box. Review or edit it, then send it when you’re ready. Choosing a suggestion alone does not send an email or change a file.

## Set up meeting recording

On the **Record meetings.** welcome screen, open setup and complete the permission prompts. Available cloud regions appear first, with a cloud option selected by default. Cloud transcription runs in your selected region with zero data retention (ZDR). Local transcription requires a model download and uses your computer’s CPU power. Select your source and choose **Continue**; an installed local model is reused.

On the final setup screen, **Meeting Summarisation** appears first and defaults on for cloud transcription, off and unavailable for local transcription. **Detect meetings** defaults on where supported and offers to record detected calls; recording still starts only when you choose **Record**. Review these choices and select **Done**. On a configured profile, **Set up again** reopens recording setup without deleting recordings or resetting granted permissions. Opening setup does not change saved choices; **Continue** applies the transcription choice and **Done** saves the final options.

## Choose a suitable surface

Use a chat for drafting, research or a question. Use **Tasks** for work that needs an owner, status, due date and attachments. Use **Workflows** for reusable drafting or review instructions and firm templates. Use **Evaluations** to measure model performance on explicit criteria. A benchmark task, a work-list task and a chat are separate records.

The [screen map](screens.md) also covers project pages, Calendar, Scheduled, native Tabular Review, Wiki and dashboards where available. Use Calendar to track deadlines, Scheduled to start work later, and Tabular Review to apply questions across documents. None is implied merely by having a due date or a reusable workflow.

The desktop app supplies local folders, document panels, native integrations, recording and Office setup. A browser connected to a remote worker can use that worker's capabilities, but does not gain access to the browser user's local folders or desktop automatically.

## Help and recovery

Ask "How do I connect a network share?", "Where do I change the app language?", or "Why is the Office add-in unavailable?" The assistant can load the help skill and read the local manual. For failures, include the exact error and the control you used. See [Troubleshooting](troubleshooting.md).

Related: [Models](models-fusion.md), [Files](files-documents.md), [Permissions and privacy](settings-privacy.md).
