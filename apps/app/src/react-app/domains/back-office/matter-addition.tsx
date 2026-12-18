import { useEffect, useRef, useState } from "react";
import type { BackOfficeRecord, BackOfficeValue } from "@legalwork/types/back-office";
import { Button } from "twenty-ui/primitives/input";
import { t } from "@/i18n";
import { DirectoryDialog } from "./twenty-controls";

/** Whether saving `next` as a project's matters gives a project that follows its matters another matter. */
export function addsFollowedMatter(project: BackOfficeRecord | undefined, next: BackOfficeValue | readonly string[] | undefined) {
  if (project?.objectId !== "projects" || !project.sharing?.follows || !Array.isArray(next)) return false;
  const before = new Set(Array.isArray(project.values.matters) ? project.values.matters.filter(id => typeof id === "string") : []);
  return next.some(id => typeof id === "string" && !before.has(id));
}

/**
 * Asked once before a project that follows its matters gets another matter:
 * that matter's people then see the project too. Never when it does not
 * follow, never when a matter is removed.
 */
export function useMatterAddition() {
  const [open, setOpen] = useState(false);
  const pending = useRef<((allowed: boolean) => void) | null>(null);
  useEffect(() => () => { pending.current?.(false); pending.current = null; }, []);
  const decide = (allowed: boolean) => { pending.current?.(allowed); pending.current = null; setOpen(false); };
  return {
    confirm: () => {
      if (pending.current) return Promise.resolve(false);
      setOpen(true);
      return new Promise<boolean>(resolve => { pending.current = resolve; });
    },
    dialog: open && <DirectoryDialog title={t("back_office.matter_addition.title")} onClose={() => decide(false)}>
      <p>{t("back_office.matter_addition.hint")}</p>
      <div className="bo-modal-footer">
        <Button size="sm" variant="ghost" autoFocus onClick={() => decide(false)}>{t("common.cancel")}</Button>
        <Button size="sm" variant="solid" color="accent" onClick={() => decide(true)}>{t("back_office.matter_addition.confirm")}</Button>
      </div>
    </DirectoryDialog>,
  };
}
