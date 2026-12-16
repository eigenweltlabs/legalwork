import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { LegalworkTaskMember } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { taskMemberOptions } from "../tasks/task-format";
import { AssigneeMark } from "../tasks/task-glyphs";
import {
  PropertyChip,
  type PropertyChipItem,
} from "../tasks/task-property-chip";
import {
  accountParams,
  firmQueryScope,
  handleAccessError,
  type RequestConnection,
} from "./request-shared";

const UNASSIGNED = "__unassigned__";

export function RequestAssignee({
  connection,
  server,
  request,
  members,
}: {
  connection: RequestConnection;
  server: string;
  request: { id: string; subject: string; assignee?: string | null };
  members: LegalworkTaskMember[];
}) {
  const { client, account } = connection;
  const cache = useQueryClient();
  const scope = firmQueryScope(connection);
  const update = useMutation({
    mutationFn: (id: string) =>
      client
        .setClientRequestAssignee(
          accountParams(account),
          server,
          request.id,
          id === UNASSIGNED ? null : id,
        )
        .catch(handleAccessError),
    onSuccess: () =>
      Promise.all([
        cache.invalidateQueries({
          queryKey: [...scope, "detail", server, request.id],
        }),
        cache.invalidateQueries({ queryKey: [...scope, "list"] }),
      ]),
  });
  const ownName =
    account.userName || account.userEmail || t("tasks.assignee_you");
  const items: PropertyChipItem[] = [
    {
      value: account.userId,
      label: t("tasks.assignee_you"),
      primary: t("requests.assign_me"),
      leading: <AssigneeMark name={ownName} />,
    },
    ...taskMemberOptions(
      members.filter((member) => member.userId !== account.userId),
    ).map((option) => ({
      ...option,
      leading: <AssigneeMark name={option.primary} />,
    })),
    {
      value: UNASSIGNED,
      label: t("requests.assign"),
      primary: t("requests.unassign"),
      leading: <AssigneeMark name={null} />,
    },
  ];
  if (
    request.assignee &&
    !items.some((item) => item.value === request.assignee)
  ) {
    items.push({
      value: request.assignee,
      label: t("requests.assigned"),
      leading: <AssigneeMark name={null} />,
    });
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <PropertyChip
        label={t("requests.assign_request", { subject: request.subject })}
        value={
          update.isPending ? update.variables : (request.assignee ?? UNASSIGNED)
        }
        disabled={update.isPending}
        items={items}
        onChange={(value) => {
          if (value && value !== (request.assignee ?? UNASSIGNED))
            update.mutate(value);
        }}
      />
      {update.isError && (
        <span role="alert" className="text-xs text-destructive">
          {t("requests.assign_failed")}
        </span>
      )}
    </div>
  );
}
