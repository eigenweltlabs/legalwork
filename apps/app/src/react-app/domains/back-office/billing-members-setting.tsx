// Who sees billing at the firm (its `backOffice.billing`): firm administrators choose everyone or named members.
// Members do not see the setting (docs/user-guide, "Who sees billing").
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "@legalwork/types/back-office";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { useFirmMembers } from "./record-sharing";
import { billingErrorText } from "./billing-errors";
import { TimeSetting, TimeSettingsGroup } from "./time-settings-controls";

const BillingMembersSchema = z.discriminatedUnion("admin", [
  z.object({ admin: z.literal(false) }),
  z.object({ admin: z.literal(true), revision: z.number(), members: z.array(z.string()).nullable() }),
]);

export function BillingMembersSetting({ client }: { client: LegalworkServerClient }) {
  const cache = useQueryClient();
  const key = ["back-office-billing-members", client.baseUrl];
  const current = useQuery({ queryKey: key, retry: false,
    queryFn: async () => BillingMembersSchema.parse(await client.backOffice("/billing-members", { team: true })) });
  const admin = current.data?.admin === true ? current.data : null;
  const members = useFirmMembers(client, Boolean(admin));
  const [chosen, setChosen] = useState<string[] | null | undefined>(undefined);
  useEffect(() => { if (admin) setChosen(admin.members); }, [admin?.revision, admin?.members?.join(",")]);
  const save = useMutation({
    mutationFn: async () => BillingMembersSchema.parse(await client.backOffice("/billing-members", { team: true, method: "PUT",
      body: { revision: admin?.revision ?? 0, members: chosen } })),
    onSuccess: data => cache.setQueryData(key, data),
    // Someone else changed the firm's policy: read it again.
    onError: error => { if (error instanceof LegalworkServerError && error.status === 409) void current.refetch(); },
  });
  if (!admin || chosen === undefined) return null;
  const changed = JSON.stringify(chosen) !== JSON.stringify(admin.members);
  return (
    <TimeSettingsGroup title={t("back_office.billing_members.title")}>
      <TimeSetting title={t("back_office.billing_members.who")} description={t("back_office.billing_members.hint")}>
        <RadioGroup value={chosen === null ? "everyone" : "chosen"} onValueChange={value => setChosen(value === "everyone" ? null : chosen ?? [])}
          aria-label={t("back_office.billing_members.who")} className="gap-2">
          <label className="flex items-center gap-2 text-sm"><RadioGroupItem value="everyone" />{t("back_office.billing_members.everyone")}</label>
          <label className="flex items-center gap-2 text-sm"><RadioGroupItem value="chosen" />{t("back_office.billing_members.chosen")}</label>
        </RadioGroup>
      </TimeSetting>
      {chosen !== null && (
        <TimeSetting title={t("back_office.billing_members.members")} description={t("back_office.billing_members.admins")}>
          <div className="flex flex-col gap-2">
            {members.isPending && <span className="text-xs text-muted-foreground" role="status">{t("timesheets.loading")}</span>}
            {(members.data ?? []).map(member => {
              // Firm administrators always see billing.
              const isAdmin = member.role === "org:admin";
              return <label key={member.userId} className="flex items-center gap-2 text-sm">
                <Checkbox checked={isAdmin || chosen.includes(member.userId)} disabled={isAdmin}
                  onCheckedChange={checked => setChosen(checked ? [...chosen, member.userId] : chosen.filter(id => id !== member.userId))} />
                {member.name || member.email || member.userId}
                {isAdmin && <span className="text-xs text-muted-foreground">{t("back_office.billing_members.administrator")}</span>}
              </label>;
            })}
          </div>
        </TimeSetting>
      )}
      <TimeSetting title={save.error ? <span role="alert" className="text-destructive">{save.error instanceof LegalworkServerError && save.error.status === 409 ? t("back_office.billing_members.conflict") : billingErrorText(save.error) ?? t("back_office.billing.save_failed")}</span> : t("back_office.billing_members.save_hint")}>
        <Button size="sm" disabled={!changed || save.isPending} onClick={() => save.mutate()}>{t("back_office.billing_members.save")}</Button>
      </TimeSetting>
    </TimeSettingsGroup>
  );
}
