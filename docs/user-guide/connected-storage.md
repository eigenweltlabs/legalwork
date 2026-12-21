# Connected storage

Open in LegalWork: [File storage](legalwork://app/settings/extensions/storage).

## Add a connection

On a new profile, **OneDrive for work or school** and **OneDrive Personal** start with **Allow write access** on. Turn it off before Microsoft sign-in for read-only access. The switch is separate for each account type. Microsoft permissions and read-only server settings still apply.

Open **App library > Integrations > Files & storage**. Select a provider and choose **Connect**, enter its location and credentials or complete its sign-in flow, choose read-only or write access as appropriate, and test the connection. A successful test confirms that the root can be listed; it does not prove write permission. Enabled connections appear as named roots in Memory Drive and under **Installed** in Integrations. Select an installed connection and choose **Manage** to edit it, or **Add another connection** to create a separate named source.

A connection you add is available in every project, not only in the project that was open when you added it. It appears under **File integrations** in Memory Drive in each project, and the assistant can use it in any project chat. A folder you connect to one project shows in that project's **Folders** panel, not in Memory Drive. Editing, pausing or disconnecting a connection changes it in every project. If two projects each had a connection with the same name, the later one is shown with a number, such as **Tresorit (2)**; rename or disconnect it under **Manage**. People you share a project with work on their own computer with their own connections; yours are not shared with them.

Account-based storage uses your own sign-in on this device. File-server and bucket connections use the configured server credentials. The current app supports account connections offered in the provider picker as well as SMB, WebDAV, S3-compatible storage, Azure Blob Storage, Google Cloud Storage, SFTP and FTP/FTPS. Available providers and authentication methods can depend on the account and runtime.

| Provider | Information to prepare |
| --- | --- |
| SMB network share | Host, share name, optional folder prefix and Windows domain, username/password. For `\\OFFICE-PC\RA-MICRO\Documents`, use host `OFFICE-PC`, share `RA-MICRO`, prefix `Documents`. |
| WebDAV | Server endpoint and the account or headers required by that server. |
| S3-compatible | Existing bucket, region, optional endpoint/prefix, and credentials or server credentials. |
| Azure Blob | Existing account/container and account key or SAS access. |
| Google Cloud Storage | Existing bucket, optional project/prefix, service-account credentials or server credentials. |
| SFTP | SSH host, port, account, root path, verified SHA256 host fingerprint, and password or private key. |
| FTP/FTPS | Host, account, root path and the supported TLS mode. |

SMB accesses the share directly without mounting it. Access to RA-MICRO folders provides files, not automatic access to its databases or E-Akte registration. Provider permissions continue to apply.

### Drives and sync folders

To add a whole network drive or sync folder, open **Files > Add** and choose **Connect** beside its name. LegalWork lists only drives and sync folders it detects on this device that are missing from **Files**. If one is missing from both lists, check that the drive is mounted or the sync app is running, then reopen **Add**.

To connect only a folder or choose read-only access, open **Files > Add**. If LegalWork suggests storage on this device, choose **Continue to Integrations**. In **Integrations > Files & storage**, select **Drive or sync folder > Connect**. Select a drive or use **Choose folder…**, name the connection, choose the access level and save.

When you choose a folder on a drive you haven't added for a project, LegalWork asks whether to add that drive as a global integration too. The project uses the folder you chose either way.

The drive then shows once in **Files** and under **File integrations**, and agents in every chat can find and use it, within your own rights there. A connection to all of Tresorit opens Tresorit Drive, with all your tresors, where this computer has it; otherwise the tresors synced here. A tresor synced to this computer shows once in Tresorit Drive, like the others, and opens from the folder it is synced to, wherever that is, and **Open in Finder** or **Open in Explorer** goes there too. LegalWork stores where the folder is for everyone, such as the share's server and name, or the sync app and the path in it. That way each computer finds it on its own drive letter or in its own sync folder. A folder that is only on this computer stays a personal connection.

## Browse, search and upload

Expand a root or folder to fetch its contents. Load additional pages when available. Search behavior is provider-dependent: filename searches and native provider search are different from full-text indexing. The returned search scope matters, especially for network shares. These connections do not automatically index their files in LegalMemory.

Files in a whole-account Google Drive connection can still open after their folders move or are renamed. LegalWork checks the file's version before and after downloading it. If the file changes or a shortcut points to a different file while it opens, refresh and open it again. Folder views and linked project folders also check that the file and its parents remain inside the selected location.

In a writable folder, upload or drop files and create folders using the available controls. Existing-name and read-only errors should be resolved rather than ignored. Pausing a connection hides/disables access without deleting its source. To [disconnect storage](files-documents.md#disconnect-storage), open **Files**, right-click the location or select its **…** menu, then choose **Disconnect storage** and confirm. Your remote files stay where they are. Deleting a file through a file action is a separate operation.

To create a folder in chat, name the connection, the existing parent folder, and the new folder separately. For example: “In Google Drive, create a folder called Versandbestätigung inside Tax/Fragebogen Steuerliche Erfassung.” LegalWork uses the exact selected parent and the new name. Invalid names and conflicting folder arguments are rejected before creating anything; an existing folder's internal identity cannot become a new Google Drive, OneDrive or SharePoint folder name.

Google Drive files and folders can be renamed in My Drive and shared drives when your account has permission. A rename keeps the same file or folder and its contents; it does not create a copy. LegalWork checks for intervening changes and refuses an existing destination. If a conflict is reported, refresh the parent folder and review its current contents before trying again.

To delete an item, open its menu in Memory Drive, choose **Delete file** or **Delete folder**, and confirm. Deleting a Google Drive item moves it to Google Drive's trash; a folder deletion includes its contents. Local working copies are kept. If the item changes while deletion is being checked, LegalWork stops and reports a conflict. Refresh and review the item before trying again.

Cloud file locations in search results, tooltips, and rename or delete dialogs show readable folder names. Before confirming a deletion, check both the connection name and the folder path. LegalWork keeps the provider's file identity internally so duplicate names still refer to the exact item you selected.

## Move and copy files

In a project chat, ask LegalWork to move or copy a file or folder, naming its source connection and destination folder. For example: “Move Contract.docx from My Drive/Matters into My Drive/Archive.” The destination folder must already exist and allow writing. Moving also requires permission to change the source; copying keeps the original and can use a read-only source. An existing item with the same name prevents the transfer.

Chat transfers use the connections available in the current project and keep the chat's access level. A chat with read-only access cannot move files or create copies, even when the storage connection itself allows writing.

Dragging a file or folder between folders in Memory Drive copies it. Within the same Google Drive, OneDrive or SharePoint connection, files are copied inside the provider without downloading and uploading their contents through LegalWork. Google Docs, Sheets and Slides stay in their native format when copied this way. Originals are kept. Copies between different connections or through other providers can still require downloading and uploading.

To move an item, ask in chat. Google Docs, Sheets and Slides copied to another connection become exported files; moving those native documents across connections is unavailable. If a transfer reports that it did not finish, refresh and inspect both folders before retrying: some copies may already exist or still be processing, and removal of originals during a move may be incomplete.

## Edit and save back

Opening a connected file downloads a working copy into the selected workspace. Google Drive, OneDrive and SharePoint working copies and new chat attachments use readable filenames without the provider's internal file ID. Files with the same name are kept in separate working-copy folders. Attachments already saved in a chat keep their existing names; attach the source again to use its readable name. Editor and agent saves update the working copy. **Save…** provides **Save to [connection]** to publish back and **Save local copy…** to keep a separate workspace file. A read-only source can still be used for a local edited copy if workspace writing is allowed.

If another person changes the source, a save can report a conflict. Keep your local draft. **Open latest from [connection]** preserves the previous working copy and opens the newer source. Review and reconcile before trying again. Conflict protection differs between cloud APIs and file-server protocols, so it is not an assurance against every external write race.

## Access changes

LegalWork checks local account and permission changes before further requests. Firm access is checked automatically while browsing, normally within about 30 seconds, and again when an operation starts writing. If an access check fails, LegalWork stops further requests. Requests already sent may finish. Reconnect only when LegalWork asks you to; a temporary connection-service outage can be resolved by trying again later.

If the firm connection service is temporarily unavailable, previously loaded firm connections stay visible in Memory Drive as **Connection unavailable**. Their files cannot be opened or changed until access is verified again. Use the refresh button to retry; Memory Drive also checks again automatically. Signing out, changing accounts, or confirmed removal of a firm connection clears its previous entry.

In the desktop app, Memory Drive can still refresh through LegalWork's local server when the computer loses internet access. Previously loaded folders can remain visible until the next access check; allow about a minute for the cached access check and request timeout. Personal connections can remain listed because their configuration is stored locally; a visible entry alone does not confirm that its storage service is reachable.

## Team storage

Connections shared by your firm appear alongside your other connections and are marked **Firm managed** on their detail page. Personal connections are marked **My own**. The detail page shows status, ownership and access together, with **File Storage Integration** identifying the connection type. Admins can share a connection and choose whether everyone receives it automatically or members add it themselves with **Add to Memory Drive**. Removing it from one workspace differs from removing the team's connection. Team features depend on sign-in, entitlements and role. Local connection credentials belong to the LegalWork installation running the connection. A separately operated LegalWork server has its own credentials.

When an admin shares a Google Drive, OneDrive or SharePoint location with **Share with team**, only the location and its settings are shared, never the admin's account. Each member signs in with their own account under **App library > Integrations > Files & storage** and sees the files that account can access.

An admin can share a drive or sync folder the same way: choose **Share with team** beside it. Each member's computer finds it where its network drive or sync app has it, so members need the same drive or sync app on their computer. Older LegalWork apps do not show shared drives until they are updated.

Related: [Files](files-documents.md), [Integrations and LegalMemory](integrations.md), [Permissions](settings-privacy.md).
