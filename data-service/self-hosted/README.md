# Data service

A firm's own data service: LegalWork's synced firm data (projects, files, Back Office, tasks, calendars, hub, policies) on the firm's infrastructure. How to run it: [docs/data-service.md](../../docs/data-service.md). Developing: [the workspace README](../README.md).

The firm-data routes, their logic and the database's migrations are data-service-core's ([core](../core)), the same code Eigenwelt's platform serves its hosted firms with. This app is the package's host at the firm and adds what a firm's copy needs around it.

```
src/
  main.ts          the commands: serve (default), migrate, backup
  config.ts        settings, all from the environment
  log.ts           one JSON object per log line
  http/            the HTTP server: the package's routes at /api and their paths
  auth/            data tokens: who calls, as Eigenwelt signed it
  host/            the package's host here: callers from data tokens, members from the directory
  eigenwelt/       the one line to Eigenwelt, always outbound
    client.ts        the signed calls
    identity.ts      this service's own key
    state.ts         the connection: firm, platform, status
    connect.ts       asking to be connected; replicas taking up the connection
    poll.ts          every few seconds: health out; directory, revocations, tasks in
    directory.ts     the firm's members and task sources
    handover.ts      tasks intake handed over
    move.ts          copying a hosted firm's data here
  database/        migrations, the backup before them, the owner's connection, the leader lock
  updates/         the firm's updater: which release to run, and what it did
  jobs/            background work: object deletions, calendar reminders
  __integration__/ tests against a real Postgres
scripts/           build, route table (pnpm routes)
compose/           a ready Docker Compose setup with the updater
minimum-version    the oldest version a release still supports
```

