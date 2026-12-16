/** @jsxImportSource react */
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { relaunchDesktopApp, type ServerProcessStatus } from "../../app/lib/desktop";

type ServerProcessBridge = NonNullable<NonNullable<Window["__LEGALWORK_ELECTRON__"]>["serverProcess"]>;

/** Only a server process the supervisor gave up on needs the notice; main never reports restarts or in-process mode as stopped. */
export function showsServerStoppedNotice(status: ServerProcessStatus | null | undefined): boolean {
  return status?.stopped === true;
}

/**
 * Reads the status once (for a window opened after the stop) and follows every change.
 * An event that arrives before the first read answers wins over that read.
 */
export function watchServerProcessStatus(bridge: ServerProcessBridge | undefined, onChange: (stopped: boolean) => void): () => void {
  let heard = false;
  let disposed = false;
  const unsubscribe = bridge?.onStatus?.((status) => {
    heard = true;
    onChange(showsServerStoppedNotice(status));
  });
  void bridge?.status?.().then((status) => {
    if (!disposed && !heard) onChange(showsServerStoppedNotice(status));
  }, () => undefined);
  return () => {
    disposed = true;
    unsubscribe?.();
  };
}

export function ServerStoppedNoticeView({ restarting, onRestart }: { restarting: boolean; onRestart: () => void }) {
  const titleId = useId();
  const bodyId = useId();
  return (
    <div
      data-testid="server-stopped-notice"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      className="fixed inset-0 z-[1001] flex overflow-y-auto bg-dls-surface/95"
    >
      <div className="m-auto flex w-full max-w-[360px] flex-col items-center gap-4 px-6 py-8 text-center">
        <h2 id={titleId} className="text-[14px] font-medium leading-5 text-foreground">{t("server_stopped.title")}</h2>
        <p id={bodyId} className="text-[12px] leading-5 text-dls-secondary">{t("server_stopped.body")}</p>
        <Button size="sm" autoFocus disabled={restarting} onClick={onRestart}>{t("boot.restart_app")}</Button>
      </div>
    </div>
  );
}

/** Blocking notice when LegalWork's local server process stopped and could not be restarted. */
export function ServerStoppedNotice() {
  const [stopped, setStopped] = useState(false);
  const [restarting, setRestarting] = useState(false);
  useEffect(() => watchServerProcessStatus(window.__LEGALWORK_ELECTRON__?.serverProcess, setStopped), []);
  if (!stopped) return null;
  const restart = () => {
    setRestarting(true);
    // Resolves without quitting when the user keeps unsaved changes open; the notice stays.
    void relaunchDesktopApp().catch(() => toast.error(t("settings.restart_failed"))).finally(() => setRestarting(false));
  };
  return <ServerStoppedNoticeView restarting={restarting} onRestart={restart} />;
}
