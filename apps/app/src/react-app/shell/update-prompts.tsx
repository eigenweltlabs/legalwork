/** @jsxImportSource react */
import { useEffect, useState } from "react";
import { CircleAlert, Info } from "lucide-react";

import { openDesktopUrl } from "@/app/lib/desktop";
import { isElectronRuntime } from "@/app/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress, ProgressLabel, ProgressValue } from "@/components/ui/progress";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { checkForUpdatesInBackground, downloadUpdateNow, installUpdateNow } from "../domains/settings/state/electron-updater-state";
import { dueReminder, markReminderShown } from "../domains/settings/state/update-reminder";
import { useUpdateStatusStore } from "../domains/settings/state/update-status-store";
import { useBackgroundWorkActive } from "./background-work";
import { useDetachedWindow } from "./use-detached-window";

/** How often the open window looks at the clock; the update check itself runs at most hourly. */
const TICK_MS = 5 * 60_000;
const POSTPONE_MS = 60 * 60_000;
const DOWNLOAD_PAGE = "https://eigenweltlabs.com/legalwork/download";

/** Close the dialog first: the app may ask about unsaved changes before it restarts. */
async function restartToUpdate() {
  const { required, setDialog } = useUpdateStatusStore.getState();
  setDialog(null);
  const outcome = await installUpdateNow();
  if (outcome === "failed") setDialog(required ? "required" : "reminder");
  if (outcome === "cancelled" && required) setDialog("required");
}

/**
 * Checks for updates in the background and asks the member to restart: a small
 * card after three days, a dialog after a week, and at once when this version
 * may not go on. One window does this for the whole app.
 */
export function UpdatePrompts() {
  const detached = useDetachedWindow();
  return detached || !isElectronRuntime() ? null : <UpdatePromptsHost />;
}

function UpdatePromptsHost() {
  const state = useUpdateStatusStore((store) => store.status?.state);
  const required = useUpdateStatusStore((store) => store.required);
  const dialog = useUpdateStatusStore((store) => store.dialog);
  const setDialog = useUpdateStatusStore((store) => store.setDialog);
  const installing = useUpdateStatusStore((store) => store.installing);
  const working = useBackgroundWorkActive();
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    // Check again during long-running sessions and after returning from sleep.
    // Hidden/minimized windows do not generate periodic activity.
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      void checkForUpdatesInBackground();
    };
    tick();
    const timer = window.setInterval(tick, TICK_MS);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  const waiting = state === "available" || state === "ready";
  useEffect(() => {
    // Never step into a recording or a running chat; the next tick asks again.
    if (!waiting || working || required || installing) return;
    const reminder = dueReminder(now);
    if (!reminder) return;
    markReminderShown(reminder);
    useUpdateStatusStore.getState().dismissVersion(null);
    if (reminder === "dialog") {
      toast.dismiss("update-reminder");
      setDialog("reminder");
      return;
    }
    const ready = state === "ready";
    toast.info(t(ready ? "update_prompt.ready_title" : "update_prompt.available_title"), {
      id: "update-reminder",
      description: t("update_prompt.card_body"),
      duration: Infinity,
      action: {
        label: t(ready ? "update_prompt.restart" : "settings.update_download_button"),
        onClick: () => {
          if (ready) void restartToUpdate();
          else {
            setDialog("reminder");
            void downloadUpdateNow();
          }
        },
      },
      cancel: { label: t("app.reload_later"), onClick: () => undefined },
    });
  }, [installing, now, required, setDialog, state, waiting, working]);

  useEffect(() => {
    if (!required || installing || now < (required.postponedUntil ?? 0)) return;
    if (required.foundInUse && working) return;
    toast.dismiss("update-reminder");
    setDialog("required");
  }, [installing, now, required, setDialog, working]);

  return dialog && !installing ? <UpdateDialog working={working} /> : null;
}

export function UpdateDialog({ working }: { working: boolean }) {
  const status = useUpdateStatusStore((store) => store.status);
  const required = useUpdateStatusStore((store) => store.required);
  const setRequired = useUpdateStatusStore((store) => store.setRequired);
  const blocking = useUpdateStatusStore((store) => store.dialog === "required") && required !== null;
  const setDialog = useUpdateStatusStore((store) => store.setDialog);

  const version = required?.version ?? status?.version ?? "";
  const ready = status?.state === "ready";
  const downloading = status?.state === "downloading";
  const failed = status?.state === "error";
  const total = status?.totalBytes ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round(((status?.downloadedBytes ?? 0) / total) * 100)) : 0;
  // An update that cannot be installed must never keep people from their files.
  const stuck = blocking && (failed || required.installFailed);
  const postpone = () => {
    if (required) setRequired({ ...required, postponedUntil: Date.now() + POSTPONE_MS });
    setDialog(null);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !blocking) setDialog(null); }}>
      <DialogContent showCloseButton={!blocking} data-testid="update-dialog">
        <DialogHeader>
          <DialogTitle>
            {t(blocking ? "update_prompt.required_title" : ready ? "update_prompt.ready_title" : "update_prompt.available_title")}
          </DialogTitle>
          <DialogDescription>
            {t(blocking ? "update_prompt.required_body" : ready ? "update_prompt.ready_body" : "update_prompt.available_body", { version })}
          </DialogDescription>
        </DialogHeader>
        {downloading ? (
          <Progress value={percent} className="w-full">
            <ProgressLabel className="font-normal text-muted-foreground">{t("settings.update_downloading")}</ProgressLabel>
            <ProgressValue className="text-sm" />
          </Progress>
        ) : null}
        {failed && status.message ? (
          <Alert variant="destructive"><CircleAlert /><AlertDescription>{status.message}</AlertDescription></Alert>
        ) : null}
        {stuck ? (
          <Alert><Info /><AlertDescription>
            {t("update_prompt.stuck")}{" "}
            <Button variant="link" className="h-auto p-0" onClick={() => void openDesktopUrl(DOWNLOAD_PAGE)}>{t("update_prompt.download_page")}</Button>
          </AlertDescription></Alert>
        ) : working && ready ? (
          <Alert><Info /><AlertDescription>{t("settings.update_restart_active_tasks")}</AlertDescription></Alert>
        ) : null}
        <DialogFooter>
          {stuck ? (
            <Button variant="outline" onClick={postpone}>{t("update_prompt.continue")}</Button>
          ) : blocking && required.foundInUse && required.postponedUntil === null ? (
            <Button variant="outline" onClick={postpone}>{t("update_prompt.in_one_hour")}</Button>
          ) : !blocking ? (
            <Button variant="outline" onClick={() => setDialog(null)}>{t("app.reload_later")}</Button>
          ) : null}
          {ready || downloading ? (
            <Button disabled={downloading} onClick={() => void restartToUpdate()}>{t("update_prompt.restart")}</Button>
          ) : (
            <Button onClick={() => void downloadUpdateNow()}>
              {t(failed ? "update_prompt.retry" : "settings.update_download_button")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
