# @teameigenweltlabs/data-service-core

LegalWork's firm data: projects and their files, wikis, the Back Office, tasks, calendars, the firm's hub, policies and team storage settings. The same code serves it in two places:

- **Eigenwelt's platform**, for the firms it hosts.
- **A firm's own data service** ([`data-service/self-hosted`](../self-hosted/README.md)), on the firm's infrastructure.

Sign-in, billing and the model gateway stay with Eigenwelt. This package never talks to them: it asks its **host**, the program it runs in, for everything it does not own.

## The host

A host implements `DataHost` (`src/host/contract.ts`) and installs itself once, before the first request:

```ts
import { installDataHost, type DataHost } from "@teameigenweltlabs/data-service-core/host";

const host: DataHost = { /* who is calling, the firm's members and plan, … */ };
installDataHost(host);
```

It answers:

- **Who is calling:** each route's caller check (`resolveIntakeCaller`, `resolveHubCaller`, `storageCaller`, `policyAdmin`, `policyMember`), as a `DataCaller` with the firm's plan as plain values.
- **The request's database scope:** `withTenantRequest` and `withServiceRequest`.
- **The firm's members:** `loadOrgMembers`, `currentMemberRole`.
- **Whether the firm is served here:** `firmIsActive`, `firmDataServedHere`, `relocatedFirmDataUrl`, `firmDatasetId`.
- **Calendar links:** `placeCalendarFeed`.

## Routes

`src/routes` has one `route.ts` per path under `/api`, in the Web Fetch style: each exports its methods as `(request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>`. A Next.js app re-exports them as its route files. A plain server matches the path and calls the method (`data-service/self-hosted/src/http`).

## Layout

```
src/
  routes/          the HTTP routes, by path under /api
  host/            the host contract and installDataHost()
  api.ts           what the platform does with its hosted firms' data in-process
  contract/        the wire contract: Back Office, org policy, project metadata, data service
  db/              the database layer: pool, request scope, row security, the firm-data tables
  back-office/     records, models, views, files, timesheets, the audited history
  calendar/        project calendars, subscription links, reminders
  tasks/           tasks, notes and attachments
  projects/        projects and their files, members and content
  wikis/           wikis (projects of their own kind)
  hub/             the firm's shared skills, workflows, connectors, prompt sets and LegalWork apps
  org-policy/      the firm's policy for LegalWork
  team-storage/    the firm's storage connections
  storage/         objects in the object store, and their deletion
  sync/            what changed, pushed to every connected LegalWork
  desktop/         members' desktop settings
  secrets/         secrets at rest, and sealed for moving a firm's data
  http/            request and error helpers
  testing/         a stand-in S3 and Azure test storage for this workspace's tests (not published)
migrations/        the database of a firm's data service, applied in name order
```

## Developing

In [`data-service/`](../README.md): `pnpm --filter @teameigenweltlabs/data-service-core typecheck`, `test` and `build`.

Imports inside the package name the `.ts` file; the build writes `dist/` with `.js` imports and type declarations. In a workspace, consumers read `src/` directly (they need `allowImportingTsExtensions` in their tsconfig); the published package has `dist/`.

## Licence

MIT, see [LICENSE](LICENSE).
