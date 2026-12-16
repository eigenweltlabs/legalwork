import pg from "pg";
import { startFakeS3 } from "@teameigenweltlabs/data-service-core/testing/fake-s3";
import { migrate } from "../database/migrate";

/** A fresh database for each run, migrated as the service migrates itself, and a stand-in S3. */
export default async function setup(): Promise<() => Promise<void>> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/data_service_test");
  const name = url.pathname.slice(1);
  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  process.env.BACK_OFFICE_AUDIT_ENCRYPTION_KEY = "b2".repeat(32);
  await migrate(url.toString());
  // Applying twice is a no-op.
  if ((await migrate(url.toString())).length !== 0) throw new Error("migrations re-applied");
  const s3 = await startFakeS3();
  Object.assign(process.env, {
    STORAGE_S3_ENDPOINT: s3.url,
    STORAGE_S3_REGION: "eu-central-1",
    STORAGE_S3_BUCKET: "firm-data",
    STORAGE_S3_ACCESS_KEY_ID: "test-access-key",
    STORAGE_S3_SECRET_ACCESS_KEY: "test-secret-key",
    TEST_FAKE_S3: "1",
  });
  return async () => {
    await s3.close();
    const cleanup = new pg.Client({ connectionString: adminUrl.toString() });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await cleanup.end();
  };
}
