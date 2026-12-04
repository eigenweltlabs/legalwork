import { useState, type ReactNode } from "react";
import type { AppIssue } from "@legalwork/types/apps";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { Surface } from "@/react-app/design-system/surface";
import { useAppMutations } from "./app-queries";
import { AppIssueList } from "./app-states";

/**
 * Registers an app from a folder on this computer, and says how it went: a
 * toast when the app is in, or `refused` (to place where the member is
 * looking) with what the folder still needs.
 */
export function useRegisterApp(client: LegalworkServerClient | null): { run: (path: string) => void; pending: boolean; refused: ReactNode } {
  const { register } = useAppMutations(client);
  const [refused, setRefused] = useState<AppIssue[] | null>(null);
  const run = (path: string) => {
    setRefused(null);
    register.mutate(path, {
      onSuccess: (result) => {
        if (result.ok && result.app) toast.success(t("apps.register.done", { name: result.app.name }));
        else setRefused(result.issues);
      },
      onError: (error) => toast.error(t("apps.register.failed"), { description: error.message }),
    });
  };
  return {
    run,
    pending: register.isPending,
    refused: refused ? (
      <Surface variant="inset" role="alert" className="grid gap-3 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium">{t("apps.register.refused_title")}</p>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{t("apps.register.refused_body")}</p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setRefused(null)}>{t("common.close")}</Button>
        </div>
        <AppIssueList issues={refused} />
      </Surface>
    ) : null,
  };
}
