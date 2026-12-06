import { t } from "@/i18n";
import type { RequestStatus } from "@legalwork/types/client-requests";
import {
  LegalworkServerError,
  type EigenweltAccountIdentity,
  type LegalworkServerClient,
} from "@/app/lib/legalwork-server";
import { refreshEigenweltEntitlementsAfterAccessError } from "../connections/eigenwelt-entitlements";
export const statusLabels = {
  new: "requests.new",
  in_progress: "tasks.status_in_progress",
  waiting: "requests.waiting",
  done: "tasks.status_done",
} as const;
const dot = {
  new: "bg-sky-500",
  in_progress: "bg-amber-500",
  waiting: "bg-violet-500",
  done: "bg-emerald-500",
};
export function RequestBadge({ status }: { status: RequestStatus }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs">
      <span aria-hidden className={`size-1.5 rounded-full ${dot[status]}`} />
      {t(statusLabels[status])}
    </span>
  );
}
export type RequestConnection = {
  client: LegalworkServerClient;
  account: EigenweltAccountIdentity;
  startChat: (server: string, id: string) => void;
};
export function firmQueryScope({
  client,
  account,
}: Pick<RequestConnection, "client" | "account">) {
  return [
    "firm-requests",
    client.baseUrl,
    client.credentialScope,
    account.orgId,
    account.userId,
  ] as const;
}
export function accountParams(account: EigenweltAccountIdentity) {
  return new URLSearchParams({ org: account.orgId, user: account.userId });
}
export function handleAccessError(error: unknown): never {
  if (
    error instanceof LegalworkServerError &&
    (error.status === 401 || error.status === 403)
  )
    refreshEigenweltEntitlementsAfterAccessError();
  throw error;
}
