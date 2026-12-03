/** Scaleway private Postgres uses its instance CA and TLS server name. Cloud
 * SQL sockets retain their existing keyless transport without these settings. */
export function databaseTls(env: Readonly<Record<string, string | undefined>> = process.env) {
  const ca = env.DATABASE_CA_PEM;
  const servername = env.DATABASE_TLS_SERVER_NAME;
  if (!ca && !servername) return undefined;
  if (!ca?.includes("-----BEGIN CERTIFICATE-----") || !servername || !/^[a-zA-Z0-9.-]+$/.test(servername)) {
    throw new Error("Database TLS requires the instance CA and its verified server name");
  }
  const url = new URL(env.DATABASE_URL ?? "");
  if (["sslmode", "sslrootcert", "sslcert", "sslkey"].some(key => url.searchParams.has(key))) {
    throw new Error("Database URL SSL parameters must not override regional certificate verification");
  }
  return { ca, servername, rejectUnauthorized: true };
}
