// Worker thread: authenticates every Back Office journal entry (see
// authenticateBackOfficeJournalInWorker). Reads only; posts public results.
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import { openSqlite } from "../runtime-db.js";
import { readBackOfficeStreamKey } from "./audit-storage.js";
import { authenticateJournalEntries } from "./journal.js";

const input = z.object({ database: z.string(), auditDirectory: z.string() }).strict().parse(workerData);
const db = await openSqlite(input.database, { readOnly: true });
try {
  parentPort?.postMessage({ entries: authenticateJournalEntries(db, streamId => readBackOfficeStreamKey(input.auditDirectory, streamId)) });
} finally {
  db.close();
}
