# Data service updater

Runs next to a firm's own data service and updates it to the releases Eigenwelt's release key signed, when the firm's Data service page allows it. If a new version does not serve, the previous one runs again. Setup and settings: [docs/data-service.md](../../docs/data-service.md), Updates.

It talks only to the data service (inside the firm's network) and to where the data service runs: the Docker socket, or the Cloud Run Admin API. Never to Eigenwelt.

```
src/
  main.ts            the loop: one check every UPDATER_CHECK_SECONDS, or once (Cloud Run job)
  config.ts          settings, all from the environment, checked at the start
  log.ts             one JSON object per log line
  updater.ts         one check: which release, signature, swap, wait until it serves, roll back
  release.ts         the release key check, and the image from a mirror by the same digest
  data-service.ts    the data service's updater API: /updater/target and /updater/status
  backends/
    backend.ts       what a place the data service runs in must do: prepare, swap, keep, roll back
    docker.ts        Docker (Compose, a VM): a new container with the old one's settings
    docker-api.ts    the Docker Engine API over its socket
    env-file.ts      Compose's .env, kept in step with the installed version
    cloud-run.ts     Cloud Run: a new revision, traffic back to the previous one on failure
  test/releases.ts   a test release key and releases it signs
scripts/
  build.mjs          bundles dist/main.js
  release-key.mjs    makes Eigenwelt's release key and signs a release (docs/data-service.md, Releasing)
```

Tests and builds: [the workspace README](../README.md).
