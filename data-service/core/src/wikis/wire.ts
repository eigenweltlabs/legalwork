import type { ProjectCaller } from "../projects/access.ts";
import { loadMemberIds, type ProjectRow } from "../projects/wire.ts";

export type WikiWire = {
  id: string;
  name: string;
  ownerUserId: string;
  role: "owner" | "member";
  access: "org" | "members";
  memberIds: string[];
  createdAt: string;
  updatedAt: string;
};

export async function serializeWikis(rows: ProjectRow[], caller: ProjectCaller): Promise<WikiWire[]> {
  const members = await loadMemberIds(rows.map((row) => row.id));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId,
    role: row.ownerUserId === caller.userId ? "owner" : "member",
    access: row.access,
    memberIds: members.get(row.id) ?? [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}
