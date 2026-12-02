// A firm's own data service (docs/data-service.md).
//   node dist/main.js           migrate, connect if needed (a firm admin approves), serve and poll
//   node dist/main.js migrate   only apply migrations
//   node dist/main.js backup    a dump of the database to the firm's bucket, to move to another host

import { config, settingsProblems } from "./config";
import { backUpOnRequest } from "./database/backup";
import { tryLead, type Leadership } from "./database/leader";
import { migrate } from "./database/migrate";
import { closeOwnerPool } from "./database/owner";
import { PlatformError } from "./eigenwelt/client";
import { ConnectTokenMissingError, ensureConnected, followState } from "./eigenwelt/connect";
import { loadIdentity } from "./eigenwelt/identity";
import { moveFirmData } from "./eigenwelt/move";
import { pollOnce, startPolling } from "./eigenwelt/poll";
import { requireServiceState } from "./eigenwelt/state";
import { setStarted, startServer } from "./http/server";
import { startJobs } from "./jobs/worker";
import { errorText, log } from "./log";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the firm's operators can do about a failed attempt to connect. */
function connectHint(error: unknown): string {
  const code = error instanceof PlatformError ? error.code : null;
  if (error instanceof ConnectTokenMissingError || code === "connect_token_invalid") {
    return `A firm admin creates a connect token at ${config.platformUrl()}/data-service. Set it as DATA_SERVICE_CONNECT_TOKEN and start the data service again.`;
  }
  if (code === "invalid_data_url") return "Eigenwelt refused DATA_SERVICE_PUBLIC_URL: it must be the HTTPS address LegalWork reaches this data service at.";
  if (code === "enrollment_expired" || code === "enrollment_not_found") return "No firm admin approved the code in time; a new one follows.";
  if (code === "unauthorized") return "Eigenwelt did not accept this data service's signature. Check that this machine's clock is right.";
  if (error instanceof PlatformError) return "Eigenwelt could not take the request now; the data service tries again.";
  return "Eigenwelt could not be reached; the data service tries again.";
}

async function serve(): Promise<void> {
  // A wrong setting stops the start, not the first request that needs it.
  const problems = settingsProblems();
  if (problems.length > 0) {
    log("data_service_settings_invalid", { problems });
    process.exit(2);
  }
  // Listening first: a platform's start-up check (Cloud Run) does not kill a long backup before a migration.
  const server = startServer();
  log("data_service_listening", { port: config.port() });
  if (config.migrateOnStart()) await migrate();
  const identity = await loadIdentity();
  log("data_service_key", { fingerprint: identity.fingerprint });
  setStarted();
  const stops: (() => void)[] = [];
  let leadership: Leadership | null = null;
  const shutdown = () => {
    for (const stop of stops) stop();
    server.close(() => void Promise.allSettled([leadership?.release(), closeOwnerPool()]).finally(() => process.exit(0)));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Every replica serves. Until it holds the lock, a replica takes up what the leading one stored.
  const lostLeadership = (error: Error) => {
    log("data_service_leadership_lost", { error: error.message });
    process.exit(1);
  };
  for (;;) {
    try {
      await followState();
      leadership = await tryLead(lostLeadership);
    } catch (error) {
      log("data_service_follow_failed", { error: errorText(error) });
    }
    if (leadership) break;
    await sleep(config.pollSeconds() * 1000);
  }
  log("data_service_leading");

  // Until a firm admin approves this data service with the code it logs.
  let state = null;
  for (;;) {
    try {
      state = await ensureConnected();
    } catch (error) {
      log("data_service_connect_failed", { error: errorText(error), hint: connectHint(error) });
      // Without a valid token only an operator can help; asking every 5 s would only fill the log.
      if (error instanceof ConnectTokenMissingError || (error instanceof PlatformError && error.code === "connect_token_invalid")) {
        await sleep(60_000);
        continue;
      }
    }
    if (state) break;
    await sleep(5_000);
  }
  // The copy resumes where it stopped, so a failed step (Eigenwelt unreachable) is tried again.
  while (requireServiceState().status === "moving") {
    try {
      // The directory first: copied tasks point at its intake addresses.
      await pollOnce();
      await moveFirmData();
    } catch (error) {
      // A firm admin stopped the copy (or an operator reset the firm): this partial copy serves nothing.
      if (error instanceof PlatformError && (error.code === "data_service_unknown" || error.code === "data_service_replaced")) {
        log("data_service_move_cancelled", {
          hint: "The copy was stopped on Eigenwelt. This data service's partial copy serves nothing. To connect the firm, start a data service on an empty database and approve its code.",
        });
        for (;;) await sleep(60 * 60_000);
      }
      log("data_service_move_failed", { error: errorText(error) });
      await sleep(30_000);
    }
  }
  let disconnected = false;
  stops.push(startPolling((status) => {
    if (status !== "disabled") { disconnected = false; return; }
    if (!disconnected) log("data_service_disconnected");
    disconnected = true;
    // A firm admin connects it again with the code it logs, with the data it has.
    void ensureConnected().then((connected) => {
      // Only after an operator reset can a connection start a copy; a fresh start runs it.
      if (connected?.status === "moving") {
        log("data_service_restarting_to_copy");
        process.exit(0);
      }
    }, (error: unknown) => log("data_service_reconnect_failed", { error: errorText(error), hint: connectHint(error) }));
  }));
  stops.push(startJobs());
  log("data_service_serving", { orgId: requireServiceState().orgId });
}

const command = process.argv[2] ?? "serve";
if (command === "migrate") {
  await migrate();
  await closeOwnerPool();
} else if (command === "backup") {
  log("data_service_backed_up", { key: await backUpOnRequest() });
} else if (command === "serve") {
  await serve();
} else {
  console.error("usage: main.js [serve|migrate|backup]");
  process.exit(2);
}
