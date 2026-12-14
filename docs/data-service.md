# A firm's own data service

A firm can keep LegalWork's synced data in its own database and storage: projects and documents, wikis, Back Office, tasks, calendars, Firm Hub, team storage settings, firm policies and desktop settings. Sign-in, billing, members, models, the gateway and intake stay with Eigenwelt.

The code is in [`data-service/`](../data-service/README.md): the data service (`data-service/self-hosted`), its updater (`data-service/updater`) and the data-service-core package (`data-service/core`), which Eigenwelt's platform runs for the firms it hosts. This guide is for a firm's operators and admins; how Eigenwelt releases it is in [data-service/RELEASING.md](../data-service/RELEASING.md).

## How it fits together

- **The firm's data service** (`data-service/self-hosted`) runs in the firm's environment with the firm's own Postgres 16 and object storage: Azure Blob Storage, or S3-compatible storage (a cloud provider's S3 service, or self-hosted Garage, SeaweedFS, RustFS or Ceph; MinIO's community edition is no longer maintained).
- **It only calls out to Eigenwelt; Eigenwelt never connects in.** It can therefore sit behind the firm's VPN. LegalWork and members' browsers must reach it, and its name needs a publicly trusted certificate.
- **Its own key, no shared secret:** at its first start the data service makes an Ed25519 key pair and keeps it in its database, sealed with `HUB_SECRET_ENC_KEY`. It signs every call to Eigenwelt with a token for exactly that call (method and path, one minute, used once), and Eigenwelt knows it by the key's RFC 7638 thumbprint. A restore of its database with its keys is the same data service.
- **Connecting** (RFC 8628's device flow, behind a token): a firm admin creates a connect token on the Data service page, and the firm's operators give it to the data service. With it, the data service registers its key with Eigenwelt and logs a short code and its fingerprint. An admin of that firm enters the code on the Data service page, checks the address and the fingerprint, and approves. Without a token of the firm nobody gets a code, so nobody can hand the firm's admins the code of a data service of their own. Nothing is connected, copied or served before that. Every admin of the firm gets an email when a data service is connected or disconnected, or its copy is stopped.
- **One connection at a time:** each approval is a new connection, and every call names the one it was approved under. A copy of the same database elsewhere (an old host after a move) has the same key but not that approval: Eigenwelt refuses it with `data_service_replaced`, and it stops serving and asks to be connected.
- **The poll** (every 10 s, `POST /api/data-plane/state`):
  - It reports the version, health and policy revision.
  - It gets back the directory (members, names, roles, intake addresses, firm plan), the revocation list, and tasks intake handed over.
  - It also reports the firm's workflows, for intake triage.
- **Data tokens:** at sign-in and every refresh, LegalWork gets `data: { url, token, expiresAt }` next to its platform token.
  - A data token is signed with Ed25519, lives 15 minutes, and names the member, firm, role and plan.
  - The data service checks it against Eigenwelt's public keys (`/api/data-plane/jwks`, cached for an hour).
  - It refuses tokens for another firm and tokens of members on the revocation list. Removing a member or changing their role puts them on that list.
  - Signing out does not: LegalWork gets no new token, and the one it holds expires within 15 minutes. The same holds for the platform's own token.
- **The platform's pages** get a browser data token from `/api/data-token` and call the data service directly. CORS allows only the platform's origin.
- **Intake** still receives mail at Eigenwelt. For such a firm the finished task, its submission and its files wait in `data_handover`. The data service fetches them and confirms. Then Eigenwelt's copy goes; Eigenwelt keeps only what deduplication and the per-key quota need of the submission.
- **Hosted firms** are unaffected. Eigenwelt's platform keeps serving them, and LegalWork versions without data service support keep working for them. A firm that moved gets `409 data_service_required` from the platform's firm-data routes. Its members need a LegalWork version that knows the data service.

## Statuses

| Status | Meaning |
|---|---|
| `invited` | An operator allowed the firm to connect a data service. Nothing changed for its members. |
| `moving` | An admin approved the firm's data service, which is copying the firm's hosted data. The platform's firm-data routes answer 503; LegalWork pauses team sync. **Stop the copy** on the Data service page goes back to `invited`: the firm stays hosted at Eigenwelt, Eigenwelt forgets the data service's key, and the partial copy serves nothing. To try again, start the data service on an empty database. |
| `active` | LegalWork and the platform's pages use the data service. |
| `disabled` | An admin disconnected it. No data tokens are issued, and the data service stops serving at its next poll; the data stays at the firm. The platform's firm-data routes answer `409 data_service_disconnected`. |

## Setting up a firm

1. **Eigenwelt** turns data services on for the firm's region (it signs data tokens there).
2. **Eigenwelt** invites the firm: its admins then see the **Data service** page.
3. **The firm's operators:**
   - Deploy the data service image by digest (`ghcr.io/eigenweltlabs/legalwork-data@sha256:…`, from the release notes) with a Postgres 16 database and an S3-compatible bucket or an Azure Blob Storage container.
   - Generate its own keys (below) and keep them in the firm's secret store, backed up like the database. They cannot be replaced: without the original `HUB_SECRET_ENC_KEY` and Back Office audit keys the data service refuses to start on its database, and its backups cannot be used either.
   - Point its name (`DATA_SERVICE_PUBLIC_URL`) at it.
4. **A firm admin:** open **Data service** on the platform and click **Create connect token**. The token is shown once; it works for 7 days, until a data service is approved, and a new one replaces it. Give it to the firm's operators, and to nobody else: Eigenwelt never asks for it.
5. **The firm's operators:** set it as `DATA_SERVICE_CONNECT_TOKEN` and start the data service. Without a valid token Eigenwelt answers `connect_token_invalid`, and the data service logs how to get one. It logs `data_service_connect_code` with a code such as `BDKM-QTWZ`, its fingerprint and how long the code is valid (15 minutes; then it logs a new one). They give the code to a firm admin; the fingerprint is also logged at every start (`data_service_key`).
6. **A firm admin:** enter the code on the Data service page and click **Look up**. Only codes of data services that named the firm's token are found. The page shows the data service's address, version and fingerprint, and whose data it holds. Check them against what the operators see, then click **Connect this data service**. It copies the firm's hosted data if there is any, and activates.
   - A data service connects only where the firm's data is. It tells Eigenwelt which firm's data it holds, if any, and Eigenwelt refuses: one holding another firm's data (`data_service_holds_other_firm`); for a firm that was connected before, one with another key (`data_service_key_changed`) or an empty one (`data_service_holds_no_data`); for a firm that never was, one holding data already (`data_service_not_empty`, e.g. left from a stopped copy). A refusal does not use up the code. Only an empty data service of a firm whose data is at Eigenwelt copies it.
   - A data service that restarts after the approval and before it took it up gets it when it asks again from the same address; no new code is needed.
   - Codes are short by design: an admin can look up at most 20 codes in 10 minutes. A code is worth nothing without an admin's approval, and the data service's key is what the approval binds.
   - Secrets in the copy (hub credentials, provider keys in policies, team storage sign-ins) are opened at Eigenwelt and sealed again with the data service's `HUB_SECRET_ENC_KEY`. On the way they are sealed to a key the data service makes for the copy and never stores (X25519 with a fresh key per secret, HKDF-SHA256, AES-256-GCM, bound to the secret's table and row). Proxies that decrypt TLS on either side, such as a TLS-inspecting outbound proxy, see only ciphertext. Eigenwelt sends them only while the firm is moving, and only to the approved data service.
7. **A firm admin:** check the data at the data service, then click **Delete the copy at Eigenwelt** on the Data service page.
   - The signed Back Office revision history stays at Eigenwelt without its content key. The firm's data service starts its own signed history, whose baseline embeds the copied audit rows.
   - Calendar subscriptions made before the move keep working: Eigenwelt keeps only where each link goes (its hash and the firm), and send calendar apps on to the data service.
   - Links made later work the same way: LegalWork gives out links at Eigenwelt, and the data service tells Eigenwelt which links it has (their hashes and members, nothing of the calendars). They therefore survive a move to another host. Calendar apps still fetch the calendar from the data service, so they must reach it.

**Connecting it again:** a disconnected data service asks again on its own, with a new connect token from a firm admin (set `DATA_SERVICE_CONNECT_TOKEN` and restart it; the approval used up the first one). It logs a new code; a firm admin enters it and approves as above; the data service then serves the data it holds and copies nothing. Only the same key connects the firm again. A new address (`DATA_SERVICE_PUBLIC_URL`) is taken over at the same time; LegalWork follows within about a minute.

**A lost data service:** if a firm's data service is gone with its database and every backup, its key is gone too, and no other data service can take the firm over. Eigenwelt then resets the firm's data service, after a firm admin disconnected it. A new, empty data service can then be approved; if a copy of the firm's data is still kept at Eigenwelt, that copy moves to it. Until then the firm stays disconnected: LegalWork keeps members' changes on their computers instead of syncing them with an older copy at Eigenwelt, or with none. Once it is approved, LegalWork tells the new database by its dataset ID (`GET /api/sync/dataset` names the ID made with the data service's database; a restart, a restored backup or a new approval keep it, Eigenwelt's own copy names none) and fills it from members' computers instead of taking what it lacks as deleted:

- each shared project's and wiki's owner shares it again under the same ID and sharing and uploads its files; members send what only they have, and differences become conflict copies; calendar items go to it again;
- Back Office keeps the records the server lacks and sends them again, after a model admin's computer put the firm model back; versions newer on a computer than on the server go back too (also after a restored backup);
- tasks go back under their IDs with their status, notes and the attachments whose bytes are on a computer; a task from the firm's inbox goes back to its inbox. Notes and put-back Back Office records count as the sender's;
- members' calendar subscription links are made again under their tokens, so calendar apps keep their links;
- the firm's hub items stay on members' computers until an admin shares items again.

Not put back: attachments of inbox tasks that no computer opened, Back Office history and saved views, the firm's connector keys, policies, desktop settings and team storage settings. A firm admin sets those again. `reset` also works on a firm whose copy is under way, which goes back to Eigenwelt, where its data still is; **Stop the copy** does the same from the Data service page.

## Moving to another host

The data moves with the data service; Eigenwelt copies nothing. Members keep working meanwhile: LegalWork keeps their changes and sends them once the data service serves again.

1. **A firm admin:** click **Disconnect data service** on the Data service page. The data service stops serving at its next poll.
2. **On the old host:** run the image with the command `backup` and the same settings, e.g. `docker run --rm --env-file data-service.env ghcr.io/eigenweltlabs/legalwork-data@<digest> backup`. It writes `backups/data-service/<time>-<version>.dump` to the bucket and logs its key (`data_service_backed_up`). Only its backup role reads every row past row security, so this works on managed Postgres too.
3. **Files:** copy every object of the bucket to the new storage under the same names, e.g. `rclone copy old:<bucket> new:<bucket>` (rclone also copies to and from Azure Blob Storage; between two Azure containers, `azcopy copy --recursive`).
4. **The new Postgres 16:** an owner login with `CREATEROLE`, and an empty database created by that login itself (on Postgres 16 another role may not give it one). As the owner, create the data service's roles first, if the server does not have them yet; the dump's grants and policies name them:
   ```sql
   CREATE ROLE legalwork_tenant NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
   CREATE ROLE legalwork_service NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
   CREATE ROLE legalwork_backup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
   GRANT legalwork_tenant, legalwork_service, legalwork_backup TO CURRENT_USER;
   ```
5. **Restore** as the owner: `pg_restore --no-owner --role=<owner> -d <database> <dump>`, without `--exit-on-error`. Expected errors name the old server's own roles (`cloudsqlsuperuser`, `azure_pg_admin`) or `COMMENT ON EXTENSION`; the data service grants its schema again at every start. Stop at any other error.
6. **Start the data service on the new host** with the same `HUB_SECRET_ENC_KEY`, `HUB_SECRET_ENC_KEY_VERSION` and Back Office audit keys, its new `DATABASE_URL`, storage and `DATA_SERVICE_PUBLIC_URL`, and a new connect token from a firm admin (`DATA_SERVICE_CONNECT_TOKEN`). The restored database brings its key, so the fingerprint is the one the firm knows. A firm admin approves the code it logs; it serves at its new address and copies nothing.
7. **Delete the old host** once the new one serves. It holds the same key but not the new approval: if it still runs, Eigenwelt refuses it (`data_service_replaced`) and it stops serving. It can only ask to be connected, and an admin would see a second request with the same fingerprint at the old address; don't approve it.

## The data service's settings

| Variable | |
|---|---|
| `DATABASE_URL` | Its Postgres 16 (owner login with `CREATEROLE`; the data service creates the `legalwork_tenant`, `legalwork_service` and `legalwork_backup` roles). Needs `pgcrypto`. |
| `DATA_SERVICE_PUBLIC_URL` | Where LegalWork and browsers reach it (HTTPS). |
| `DATA_SERVICE_PLATFORM_URL` | The firm's Eigenwelt region, e.g. `https://eu.platform.eigenweltlabs.com`, over HTTPS. The data service trusts data tokens only from this address, whatever an answer on the way names. |
| `HUB_SECRET_ENC_KEY`, `HUB_SECRET_ENC_KEY_VERSION` | The firm's own key ring for hub secrets, its provider keys and the data service's own key. |
| `BACK_OFFICE_AUDIT_PRIVATE_KEY`, `BACK_OFFICE_AUDIT_ENCRYPTION_KEY` | The firm's own Back Office audit keys: the signing key of its Back Office history and the key that encrypts its contents. |
| `STORAGE_S3_ENDPOINT`, `STORAGE_S3_REGION`, `STORAGE_S3_BUCKET`, `STORAGE_S3_ACCESS_KEY_ID`, `STORAGE_S3_SECRET_ACCESS_KEY` | Its S3-compatible bucket (Object storage, below). |
| `STORAGE_AZURE_ACCOUNT_URL`, `STORAGE_AZURE_CONTAINER` | Instead of S3: its Azure Blob Storage container, used without a key (Object storage, below). Set either these or the S3 settings, not both. |
| `AZURE_CLIENT_ID`, `AZURE_TOKEN_CREDENTIALS` | Optional, on Azure: the client ID of a user-assigned managed identity (a system-assigned one needs none), and `ManagedIdentityCredential` to sign in with the managed identity only, never with a developer's login. |
| `DATABASE_CA_PEM`, `DATABASE_TLS_SERVER_NAME` | For TLS to Postgres: the CA certificate (PEM) and the server name its certificate is checked against, both or neither. `DATABASE_URL` then carries no `sslmode` or other SSL parameters. The backup's `pg_dump` uses the same check. |
| `DATA_SERVICE_CONNECT_TOKEN` | The connect token a firm admin created on the Data service page. Needed only to ask to be connected: first, and again after a disconnect or a move to another host. |
| `DATA_SERVICE_UPDATER_TOKEN` | Optional: the token its updater calls `/updater/` with, 32 characters or more (Updates, below). Without it there is no updater route. |
| `DATA_SERVICE_POLL_SECONDS`, `DATA_SERVICE_MIGRATE_ON_START`, `DATA_SERVICE_BACKUP_BEFORE_MIGRATE`, `PORT` | Optional: 10 (2 to 3600), 1, 1, 8080. The switches take `0` or `1`. |

The data service reads all of its settings when it starts. A missing or unreadable one stops it there, with every problem in one log line (`data_service_settings_invalid`). Download links it hands out always download (`Content-Disposition: attachment`), so a file in the bucket never opens as a page at the bucket's address.

It can run as several replicas. All of them serve requests. The one holding a lock in Postgres also connects, copies, polls and runs the cleanup jobs; if it stops, another takes over within about a minute. `DATABASE_URL` must therefore reach Postgres directly, not through a pooler in transaction mode. `/health` answers from the first second: `starting` while it migrates and loads its key, then whether it is connected and serving.

## Where it runs

**Google Cloud Run**, with Cloud SQL and Cloud Storage:
- **Always on:** `--min-instances=1 --no-cpu-throttling`. It polls Eigenwelt every 10 s and runs its jobs between requests. `--timeout=900` or more keeps LegalWork's event stream (up to 14 minutes) open.
- **Database:** a Cloud SQL user is an owner with `CREATEROLE`. Attach the instance (`--add-cloudsql-instances`) and connect through its socket: `DATABASE_URL=postgresql://<owner>:<password>@localhost/<database>?host=/cloudsql/<project>:<region>:<instance>`.
- **Storage without keys:** `STORAGE_S3_ENDPOINT=https://storage.googleapis.com`, the bucket and its region, no access key (Object storage, below). The service's account needs `roles/storage.objectUser` on the bucket and `roles/iam.serviceAccountTokenCreator` on itself: Google signs the upload and download links for it.
- **Keys:** in Secret Manager, passed as variables (`--set-secrets`).
- **Reachable without Google sign-in:** LegalWork calls it with data tokens only, which the data service checks itself. Use `--allow-unauthenticated`; where an organization policy refuses `allUsers` (domain restricted sharing), `--no-invoker-iam-check` on this service.

**Azure Container Apps**, with Azure Database for PostgreSQL (flexible server) and Blob Storage:
- **Always on:** `--min-replicas 1`, external ingress to port 8080 (`--ingress external --target-port 8080`). LegalWork's event stream stays open through the ingress: the data service sends a ping every 25 seconds and ends the stream itself after 14 minutes.
- **Database:** PostgreSQL 16. Allow the extension first: server parameter `azure.extensions` set to `PGCRYPTO`. The server's admin login may create roles and serves as the owner in `DATABASE_URL`. For TLS, put Azure's root certificates (DigiCert Global Root G2, Microsoft RSA Root CA 2017, DigiCert Global Root CA) in `DATABASE_CA_PEM` and the server's name (`<server>.postgres.database.azure.com`) in `DATABASE_TLS_SERVER_NAME`. Allow access from Azure services in the server's networking.
- **Storage without keys:** give the app a managed identity. For a user-assigned one, set `AZURE_CLIENT_ID` to its client ID. Set `AZURE_TOKEN_CREDENTIALS=ManagedIdentityCredential`. The identity needs two roles:
  - **Storage Blob Data Contributor** on the container, to read and write files.
  - **Storage Blob Delegator** on the storage account, to get the user delegation key that signs the links. Azure grants this key only at account level, so a role on the container alone is not enough.
  - The storage account can then refuse shared keys (`--allow-shared-key-access false`).
- **No CORS on the storage account:** LegalWork uploads and downloads with the links itself, not from a web page, and the platform's pages talk to the data service, not to the storage.
- **Keys:** as Container Apps secrets (`--secrets`, passed as `secretref:`), or as Key Vault references read with the same identity.
- **Image:** by digest, from ghcr.io or a copy in the firm's Azure Container Registry, pulled with the managed identity (`AcrPull`).
- **Updates:** there is no updater for Container Apps. Install a release with `az containerapp update --image <image>@<digest> --set-env-vars DATA_SERVICE_VERSION=<version>`, using the values from the release notes.
- **Backups:** a Container Apps job with the same image, identity, secrets and settings, and the argument `backup` (`az containerapp job create … --args backup`). Start it by hand (`--trigger-type Manual`) or on a schedule (`--trigger-type Schedule --cron-expression "0 2 * * *"`).
- **Reachable without Entra sign-in:** leave the app's authentication (Easy Auth) off, for the same reason as on Cloud Run.

**A single VM** with Docker Compose (`data-service/self-hosted/compose/` is a ready setup):
- Postgres 16, S3-compatible storage (RustFS, Garage or SeaweedFS), the data service, its updater, and a reverse proxy with automatic certificates (Caddy) for the data service's and the storage's names.
- `STORAGE_S3_ENDPOINT` is the storage's public HTTPS name: LegalWork uploads and downloads files with links signed for it. The data service can reach the same name on the machine itself, e.g. with `extra_hosts` pointing it at the proxy.
- Images by digest only (`DATA_SERVICE_IMAGE`, `UPDATER_IMAGE`, from the release notes): a digest names exactly the image that was built, signed and checked.
- The data service signs in to Postgres as its own login (`legalwork`, `DATA_SERVICE_DB_PASSWORD`), which `postgres-init.sh` creates on an empty volume: it owns the database and may create the data service's roles, but it is no superuser. The superuser (`postgres`, `POSTGRES_PASSWORD`) is only for maintenance.
- Back up the database and storage volumes, and keep the keys with them.


## Object storage

Project files and task attachments live in the bucket; Postgres keeps the records and each file's object name. LegalWork uploads and downloads files directly with links the data service signs; the data service carries only task attachments and its own backups. To check the storage it reads `.health` at the top of the bucket at every poll, and writes it when it is missing. A check that takes longer than 5 seconds counts as storage down.

- **Any S3-compatible store** that supports presigned PUT and GET links for single objects, and CopyObject. The data service uses only single-object put, get, head, copy and delete, and uploads its backup in parts.
- **Google Cloud Storage without a key:** with `STORAGE_S3_ENDPOINT=https://storage.googleapis.com` and no access key, the data service uses its Google identity instead (on Cloud Run the service's account). Google signs the links for it.
- **Azure Blob Storage, natively:** with `STORAGE_AZURE_ACCOUNT_URL` and `STORAGE_AZURE_CONTAINER`, the data service signs in with its managed identity and signs links with a user delegation key, so the storage account can refuse shared keys. No S3 gateway in front of it.
  - **Uploads:** an upload link is a Put Block of one fixed block, because LegalWork sends a plain PUT without Azure's `x-ms-blob-type` header. The link's signature requires that operation and the chunk's exact `Content-Length` (signed request headers and query parameters, storage service version 2026-04-06 or later). Storage refuses any other size, as with S3.
  - **Confirming:** the block becomes the file's object when the data service first looks at it (the confirm, the commit, or the next sync plan), which checks its size again. Azure discards blocks nobody confirms after 7 days.
  - **Downloads:** download links force a download (`rscd=attachment`).
  - **Local tests:** `STORAGE_AZURE_CONNECTION_STRING`, a connection string with a shared key, replaces the URL, for tests against Azurite (started with `--skipApiVersionCheck`; `pnpm test:azurite` in `data-service/core`). Such links cannot require the size; the size check at the confirm refuses a wrong one.
- **Lifecycle rules:** expire `uploads/` after a day (uploads that were never confirmed), and `backups/` after the time the firm keeps backups, for example 30 days. On Azure, a lifecycle management policy with the prefixes `<container>/uploads/` and `<container>/backups/`.
- **Versioning** keeps files deleted after an update recoverable (Migrations and backups, below). On Azure, turn on blob versioning, and delete old versions with a lifecycle rule.

## Updates

Eigenwelt signs each release; the firm decides when its data service installs one.

- **Release:** a manifest with the version, the image by digest and the oldest version still supported, signed with Eigenwelt's release key (Ed25519). The platform offers only releases that verify. The updater at the firm checks the signature again and runs nothing else, so not even the platform can make a firm run an image of its choice.
- **Data service page:** shows the running, the latest and the oldest supported version. A firm admin chooses:
  - **Manual** (the default): "Update to <version> now" asks the updater to install the latest release at its next check. It can be cancelled until then.
  - **Automatically:** on the days chosen, from a start time for 1 to 12 hours, in a time zone. In that window, the updater installs the latest release.
- **Updater:** runs next to the data service and asks it every minute which release to run (`/updater/target`, with `DATA_SERVICE_UPDATER_TOKEN`). For a newer signed release it pulls the image by digest, starts it in place of the running one, and waits up to 15 minutes until the new version serves (it backs up and migrates first). If it does not, the updater starts the previous version again. Eigenwelt then offers that version again after 6 hours, or at once when an admin asks for it. The updater never installs an older version. Its last outcome shows on the Data service page.
- **Oldest supported version:** a data service older than that answers LegalWork with 503 `data_service_outdated` and a message to update. It keeps polling, so the update still reaches it.
- **Without an updater,** nothing updates itself: set the new version and restart. With Compose, set `DATA_SERVICE_IMAGE` (by digest) and `DATA_SERVICE_VERSION` from the release notes, then `docker compose up -d`. The updater itself is updated the same way, with `UPDATER_IMAGE`; it changes rarely.

| Updater variable | |
|---|---|
| `DATA_SERVICE_URL`, `DATA_SERVICE_UPDATER_TOKEN` | Where it reaches the data service, and the data service's updater token. |
| `UPDATER_TARGET` | `docker` (default) or `cloud-run`. |
| `DATA_SERVICE_CONTAINER`, `DOCKER_SOCKET`, `UPDATER_ENV_FILE` | Docker: the data service's container, the socket (`/var/run/docker.sock`), and Compose's `.env`, in which it keeps `DATA_SERVICE_IMAGE` and `DATA_SERVICE_VERSION` current so that `docker compose up -d` starts the installed version. |
| `CLOUD_RUN_SERVICE` | Cloud Run: `projects/<project>/locations/<region>/services/<service>`. |
| `UPDATER_IMAGE_REPOSITORY` | Optional: pull the same digest from a mirror, e.g. an Artifact Registry remote repository for ghcr.io. |
| `UPDATER_CHECK_SECONDS`, `UPDATER_HEALTH_TIMEOUT_SECONDS`, `UPDATER_ONCE` | Optional: 60 (30 or more), 900, off (`1`: check once and exit). |

- **Old releases:** the updater also refuses a signed release older than the oldest version the newest signed release still supports, so a platform cannot pick an old, flawed one either. It keeps the highest such floor it has seen (with the data service, across restarts) and refuses an offer that comes without the newest signed release.

**Docker Compose:** the updater in `data-service/self-hosted/compose/` gets the Docker socket, which is root on that machine, and the Compose folder for `.env` (keep it `chmod 600`; the updater keeps its owner and mode). Pin the updater image by digest (`UPDATER_IMAGE`, from the release notes) and check it with `gh attestation verify` like the data service image: unlike the releases it installs, nothing signs the updater for you. Caddy keeps `/updater/` off the internet.

**Cloud Run:** the updater runs as a Cloud Run job, started every 5 minutes by Cloud Scheduler:
- `UPDATER_TARGET=cloud-run`, `UPDATER_ONCE=1`, `CLOUD_RUN_SERVICE`, `DATA_SERVICE_URL` (the service's address), `DATA_SERVICE_UPDATER_TOKEN` from Secret Manager; `--task-timeout=30m --max-retries=0`.
- Cloud Run does not pull from ghcr.io: create an Artifact Registry remote repository for `https://ghcr.io` and set `UPDATER_IMAGE_REPOSITORY=<region>-docker.pkg.dev/<project>/<repository>/eigenweltlabs/legalwork-data`.
- The job's service account needs `roles/run.developer` on the data service and `roles/iam.serviceAccountUser` on the data service's own account. It deploys the new image as a new revision; if that revision does not become ready or serve, traffic goes back to the previous one.
- `/updater/` is then reachable at the service's public address; `DATA_SERVICE_UPDATER_TOKEN` protects it. With several instances, each answers the updater alike: the database holds what the updater needs.

## Migrations and backups

- A new version applies its migrations when it starts. If the database already holds data, it first writes a `pg_dump` of it to the bucket, as `backups/data-service/<time>-before-<version>.dump`, and migrates only if that worked.
- If a migration fails, nothing of it stays and the data service does not start (`data_service_migrated` is missing from its log; the error says why). Restarts of the same version use the backup it already took (`data_service_backup_reused`) instead of writing a new one each time. Start the previous version, which runs on the unchanged database, until a fixed version is out.
- A version older than the one that last migrated the database refuses to start (`data_service_database_newer`): the newer schema may hold what the older version cannot read or would break. Run that version or a newer one, or go back as below.
- The backup holds every firm-data row, so the bucket's protection applies to it. Backups stay until the firm removes them; a lifecycle rule on `backups/`, for example 30 days, does that.
- `DATA_SERVICE_BACKUP_BEFORE_MIGRATE=0` turns it off, for firms whose own database backups cover updates.
- **Going back to the previous version after a migration went through:**
  1. Stop the data service.
  2. Create an empty database on the same server and restore the backup into it as the owner: `pg_restore --exit-on-error -d <new database> <backup>.dump`. The image includes `pg_restore`.
  3. Point `DATABASE_URL` at the new database and start the previous version.
- Files are not in the backup; they stay in the bucket. Keep versioning on, so files deleted after the update can come back too.
- A backup is only usable with the keys the data service ran with (`HUB_SECRET_ENC_KEY` and the Back Office audit keys); keep them with it.

## Not available at a firm's own data service

- **Team sign-in to cloud storage through Eigenwelt's connector (Nango).** Members connect with their own sign-in.
- **Re-running triage on a handed-over task** from the platform's submission archive. Triage runs once, when the task is handed over.

