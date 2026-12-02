# Data service

LegalWork's firm data (projects and their files, wikis, Back Office, tasks, calendars, Firm Hub, policies, team storage settings) on a firm's own infrastructure, and the code Eigenwelt's platform serves the same data with for the firms it hosts. How to run it: [docs/data-service.md](../docs/data-service.md).

| Folder | Package | |
|---|---|---|
| [`core/`](core/README.md) | `@eigenweltlabs/data-service-core` | The firm-data routes, their logic, tables, migrations and wire contract. Published to GitHub Packages; Eigenwelt's platform runs it for hosted firms. |
| [`self-hosted/`](self-hosted/README.md) | `@legalwork/data-service` | A firm's data service: the package's host at the firm, its line to Eigenwelt, migrations and backups. Image `ghcr.io/eigenweltlabs/legalwork-data`. |
| [`updater/`](updater/README.md) | `@legalwork/data-service-updater` | Installs the signed releases a firm allows, next to its data service. Image `ghcr.io/eigenweltlabs/legalwork-data-updater`. |

This is a pnpm workspace of its own, with its own lockfile: its server dependencies stay out of the desktop app's. Run everything from this folder.

```bash
pnpm install
```

```bash
pnpm typecheck
```

```bash
pnpm test
```

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/data_service_test pnpm --filter @legalwork/data-service test:integration
```

The integration tests need a Postgres 16 server; they create and drop the database named in `TEST_DATABASE_URL`.

```bash
docker build -f self-hosted/Dockerfile -t legalwork-data:dev .
```

CI: `.github/workflows/ci-data-service.yml`. Releases: `.github/workflows/release-data-service.yml` (images and the signed release) and `.github/workflows/release-data-service-core.yml` (the package); see docs/data-service.md, Releasing.
