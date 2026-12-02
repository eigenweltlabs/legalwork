# Troubleshooting

Open in LegalWork: [Updates](legalwork://app/settings/updates), [AI Providers](legalwork://app/settings/ai).

Start with the exact error, current workspace, platform and action that failed. Check whether the failure is in the app UI, its worker, a model provider or a connected service. A successful connection test for one does not test the others.

After an engine upgrade, LegalWork copies your saved chat history into the new engine database before making chats available. It keeps the original database and a separate history backup. Development builds migrate their own saved development profile; they do not import the installed app's history. If an upgrade reports a history migration error or existing chats cannot be found, keep the profile intact and export diagnostics. Resetting your profile is not required to recover the saved chats.

The migration screen shows the current stage, project and completed work. Counts can change units when LegalWork moves from checking files to copying data or relocating saved chats. The bar measures that stage, so a completed bar can be followed by another stage. Keep the app open until migration finishes and your projects open. A bar without a percentage means LegalWork is still finding the total; the completed-work counter can continue to increase. If migration fails, restart the app to resume and collect logs if the same error returns.

When moving a project's hidden support folders to local storage, LegalWork skips installed Node dependencies (`node_modules`), Python virtual environments identified by `pyvenv.cfg`, and known Python, package-manager, build and browser caches. These skipped contents are also excluded from migration checks, progress totals and the new local recovery backup. Your original folders remain preserved. Documents, scripts, package manifests and lockfiles, `.env` configuration files, browser settings and bundled skill libraries are kept. LegalWork does not export installed packages or rebuild environments. If an agent later needs a missing dependency, it can install it while doing that task; this is not an automatic migration step. Dependencies already copied by an earlier migration attempt are left in place.

LegalWork also upgrades older saved connector settings during startup and retries settings that an earlier upgrade could not import. It preserves the original settings, credentials and permission rules. If startup still reports invalid settings, keep your profile intact and export diagnostics instead of deleting the saved connectors.

| Symptom | What to check |
| --- | --- |
| Startup reports "Derivative artifacts must contain ordinary files" | Install the current official desktop build while retaining your existing app profile. If the error remains, send support the saved startup log and app version; the log identifies the rejected file path, file type, link count and permissions. Do not reset your profile. |
| Startup reports "LegalWork's previous engine does not respond" | A program, usually LegalWork's engine from an earlier session, still holds the engine's address but does not respond. Wait a minute, then restart LegalWork. If the message returns, sign out of the computer and back in (on a shared Windows server, sign out of your session), or restart the computer, then open LegalWork again. If it still appears, choose **Collect logs for support** on the startup error screen and send the log. Do not reset your profile. |
| No model available | Connect a provider in AI Providers; check disabled-provider filters, the account's available models, key source and any provider error. |
| New project or wiki cannot start a task | Read the project setup error. Retry setup after resolving it; the project must publish its engine configuration before accepting a task. |
| Project says its settings cannot be accessed or updated | Reconnect its drive or cloud folder and make sure LegalWork can write to that project's hidden `.opencode` folder. Then click **Refresh** in the project notice. Other projects remain available; there is no need to reset the app or approve project automation. |
| A synced folder restores older generated project settings | LegalWork automatically rebuilds its own generated settings during startup and settings refreshes. It saves a private backup before replacing a divergent generated file. Restart LegalWork if the project remains blocked. Keep manual OpenCode settings in a separate config file; authored files and files without LegalWork's ownership record are preserved. If repair reports a backup error, check free disk space and access to LegalWork's data folder, then restart. |
| Message delivery is unconfirmed or paused | Inspect the linked chat before retrying. Resolve the displayed cause, then resume the queued message explicitly. A lost response does not prove the message was rejected. |
| Older chat reports missing migration data | Keep the recovery copies and contact support. Do not delete the app database or reset permissions to bypass the recovery error. |
| Model request fails | Read the error card in the chat and click it to see the provider's original message. LegalWork retries dropped connections, busy models and provider outages automatically. If the card stays, choose **Retry**. For a safety-filter block, an unavailable model, sign-in or quota problem, follow the card's other button first. Reconnecting storage will not fix a provider quota. See [Workspaces and chats](workspaces-chats.md). |
| File cannot be found or accessed | Confirm the workspace/worker and path. Check Permissions, remote-worker role, and source/provider permissions. An attachment in another workspace may not be present here. |
| Connector card is visible but tools are absent | Complete sign-in, enable/connect the integration, check its status and accept any required engine reload. Verify credentials on the worker that runs it. |
| Gmail or Outlook cannot connect or is unavailable in chat | Check [Email setup](email.md) for build availability, local-project access, browser sign-in, administrator consent and draft/send permissions. A Drive connection does not grant mailbox access. |
| Newly saved skill is not offered | Check Workflows > Skills or the Workflows library, the intended scope and the reload prompt. Loose files outside the library are not a library installation. |
| Connected file edited but source unchanged | Local saves affect the working copy. Use Save to the named connection and inspect any permission or conflict error. Preserve the local draft. |
| Storage search finds nothing | Check root/folder, search scope and pagination. Filename search is not guaranteed full-text search. Try the known folder and confirm the connector is live. |
| Task or workflow missing | Clear filters, select the intended Local/Team view, check sign-in/sync status and role. Ordinary tasks and benchmark tasks are separate lists. |
| Recording cannot start | Install/select a transcription model, choose an available audio source and check OS microphone/capture permissions. |
| Dictation does not insert | Check the target cursor, shortcut readiness and Accessibility/Input Monitoring on macOS. Recover failed dictations from Recorder history. |
| Office sidebar cannot connect | Keep LegalWork running, verify add-in/certificate/listener status in Office Add-ins, and fully restart Office after installation. |
| Remote worker cannot connect | Check the returned URL and credential, reachability, host availability and role. The browser client cannot repair a stopped remote machine by itself. |
| Button names differ | Confirm the display language in Customization and look up the exact key/label in the bundled i18n reference. |
| Calendar or another documented screen is missing | Check this build's [screen inventory](screens.json) and [screen map](screens.md). Newer-screen instructions are conditional; account access and platform can further restrict them. |
| Dated task missing from Calendar | Confirm the task has a date, the chosen project, active filters, task-sharing scope and current sync status. A task and a deadline are separate records. |
| Scheduled run did not happen | Check active/paused state, time zone, Next run, runtime availability and whether the selected chat is busy. LegalWork must be open and the computer awake. Inspect run history and the linked chat. |
| Review cells are empty, stale or failed | Inspect document preparation and the review's actual mode/models. Continue unfinished work or retry failed cells; do not treat uncertainty as Not found. |
| Cloud transcription is unavailable | Check the selected transcription source, connection, firm model permission and region. An installed local model is a separate option. |
| Meeting detection offers nothing | Check supported OS/app, visible meeting tab and permissions. Start recording manually if detection is unavailable. |
| Shared project or wiki is not current | Inspect sync/access status and pending conflict decisions. Offline local changes are not proof of a completed upload. |

## Reload and restart

If automatic reconnection to the local service fails, **LegalWork couldn’t reconnect.** appears in the workspace. In tabbed workspaces, the message is inside the tab content, below the tab bar. Choose **Try again** to rerun local-service recovery. The button shows **Reconnecting…** while the attempt runs, and the message disappears when the connection is restored. Choose **Show details** to inspect the actual failure, or **Hide details** to collapse it. The workspace keeps its tab bar and pane layout, and you can switch between open chats to read messages already loaded on this device. Sending and changing messages resume after reconnection. Your drafts stay available while you retry. A separate startup failure screen can ask you to restart LegalWork if the service never finishes starting.

Configuration changes can require an engine reload. Use the reload prompt when offered and account for active tasks. Restarting a worker is different from switching chats or reloading the browser. A full application restart may be required after OS permission changes or an installed update. Avoid resetting configuration as the first response to an ordinary provider error.

## Updates

Open **Settings > Updates** to see the current version, release channel and last check. Use the available check, download and install/restart controls. Background checking and automatic-download preferences are separate. A check reporting an error or unsupported runtime does not mean the app is up to date. Active work can block or warn before restart. Browser/development/package-manager environments may not support the same updater as an installed desktop build.

If the desktop app is stuck on its startup or migration screen, click **Check for updates** in the bottom-right corner. It opens the Updates controls before the workspace finishes loading. The controls stay open if startup finishes while you are using them. During an active migration, keep LegalWork open until it finishes.

If startup fails, choose **Update and restart** to check for an update and install it if available. Choose **Restart LegalWork** to restart directly. If you are signed in with Eigenwelt, **Get help** shows the on-call contact or the support email. **Collect logs for support** saves a copy of the startup logs for you to review.

On Windows, verifying a downloaded update can take a minute or two. Keep LegalWork open while it prepares the installer. If an older version repeatedly reports a signature-check command error, quit LegalWork and run the matching official installer from the LegalWork download page. This retains your existing app profile; you do not need to uninstall the app or delete its settings.

## Get support in chat

1. Select **Help** above **Settings** in the bottom-left sidebar, then select **Ask LegalWork** to open a blank support chat in your last project. Describe what failed or select a starter prompt to fill the composer. You can edit the prompt before sending. Include the feature or model you were using and what you expected to happen. If the model cannot respond, select a working model in the same chat and ask again.
2. Ask LegalWork can diagnose app errors by checking recent technical errors in this chat and suggest a fix, such as choosing a compatible model or clarifying how to use a tool.
3. To report the issue, sign in with Eigenwelt in the desktop app and ask the assistant to send a support ticket. Review the report description in chat. LegalWork includes your account email and user ID so the support team can identify your account.
4. In the confirmation dialog, choose **Send with logs** to include the detailed export, **Send without logs** to send the report alone, or close the dialog to cancel. Detailed logs cover two days by default. For an older issue, ask LegalWork in chat to include more days. You can review the same export from **Settings > Updates** first. LegalWork confirms in chat when the report was sent and tells you whether logs were attached.

If you are signed in with Eigenwelt, LegalWork checks who is on duty each time you open **Help**. The **For urgent issues:** section shows the current contact. Select **Email** or **Calendar** to reach them. Select **Phone** to see the number, then select **Call** to open your calling app. While the contact loads, **Email** opens a draft to chris@eigenweltlabs.com. If nobody is on duty or their contact details are unavailable, that email button fills the row.

## Diagnostics and recovery

In the desktop app, open **Settings > Updates** and find **Detailed support logs**. **Days** defaults to **2** and accepts **1** through **365**. This selects chats active during that period. Click **Export diagnostic traces** and choose where to save the JSON file. The export includes application logs, runtime status, execution events, tool names, arguments, results, errors, model details, token usage and timestamps. Original identifiers connect chats, child agents, messages and tool calls. Message records contain technical metadata. The export removes message bodies, reasoning, chat titles, summaries and attachment bytes. It redacts credentials and exact copies of retained message bodies where detected.

The attachment sent from chat is a compressed copy of this JSON export. If a long export is too large to attach, choose a shorter period in the confirmation dialog or save the full file from Updates for review.

This report still contains file paths, commands and potentially document excerpts or paraphrases inside tool results and logs. It is not an anonymous or content-free report. Review before sharing; secret redaction is best effort. It covers up to 100 chats active during the chosen period, their recent message and tool metadata, and dated execution events within that period. Each engine section includes up to 20,000 records. Application logs include tails of up to ten log files: dated entries are filtered to the selected period, and stack traces stay with their preceding entry. Undated log files use their last modification date. Current runtime snapshots, session metadata and events without timestamps can include context outside the selected period. Individual strings and total trace text are capped, and the report marks truncation. An export does not upload anything or change your chats. The local service must be running. Missing sources are recorded in the file. Events that were never recorded cannot be reconstructed; reproduce the problem and export again if support needs a newer trace.

Advanced/Debug surfaces provide runtime health and diagnostics when exposed. Recovery can offer configuration reset, cache repair or leftover-container cleanup, but it is not a normal navigation item in this build. These actions have different effects; use the actual diagnostic surface and read its explanation before applying one. Preserve user files and configuration needed for recovery.

When reporting a problem, include the app version, operating system, selected local/remote workspace type, steps, exact error and whether it reproduces. Exclude credentials and unrelated matter content. This manual is not a record of your current runtime status.

Related: [Settings](settings-privacy.md), [Feature availability](feature-availability.md), [Localization](localization.md).
