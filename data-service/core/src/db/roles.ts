// The two database roles firm-data queries run as (data-service/core/README.md):
// `tenant` for one firm's request, under row security, and `service` for work
// across firms (jobs, the platform's own calls). Neither is a login,
// superuser or BYPASSRLS role; the login only switches to them.
//
// A firm's data service keeps these names (its migrations create them). A host
// whose database already has other names sets them before its first query.

export type DatabaseRoles = { tenant: string; service: string };

let roles: DatabaseRoles = { tenant: "legalwork_tenant", service: "legalwork_service" };

const roleName = /^[a-z_][a-z0-9_]{0,62}$/;

export function useDatabaseRoles(next: DatabaseRoles): void {
  if (!roleName.test(next.tenant) || !roleName.test(next.service) || next.tenant === next.service) {
    throw new Error("Database roles are two different lowercase Postgres names");
  }
  roles = { ...next };
}

export function databaseRoles(): DatabaseRoles {
  return roles;
}
