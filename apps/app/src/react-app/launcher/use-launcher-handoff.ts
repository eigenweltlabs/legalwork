import { useEffect, useEffectEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ContentSearchResult } from "@legalwork/types/search";
import { desktopBridge } from "@/app/lib/desktop";
import { isDesktopRuntime } from "@/app/utils";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { useComposerStateStore } from "../domains/session/surface/composer-state-store";

function offerCopy(question: string) {
  toast.info(t("launcher.preserved"), {
    action: { label: t("common.copy"), onClick: () => void navigator.clipboard.writeText(question) },
  });
}

/** Consume an opaque navigation ID once the main shell can resolve its targets. */
export function useLauncherHandoff(options: {
  server?: string;
  ready: boolean;
  openResult: (result: ContentSearchResult) => void;
  openAssistant: () => Promise<string | undefined>;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const id = location.pathname === "/home" && isDesktopRuntime()
    ? new URLSearchParams(location.search).get("launcher") : null;

  const receive = useEffectEvent(async (request: string) => {
    const payload = await desktopBridge.launcherTake(request);
    if (window.location.hash !== "#/home?launcher=" + request) return;
    navigate("/home", { replace: true });
    if (!payload || payload.server !== options.server) {
      toast.error(t("launcher.unavailable"));
      return;
    }
    const { action } = payload;
    switch (action.kind) {
      case "result":
        options.openResult(action.result);
        return;
      case "recording":
        navigate("/recorder?recording=" + encodeURIComponent(action.id), { replace: true });
        return;
      case "page":
        navigate(action.page === "settings" ? "/settings/shell" : "/" + action.page, { replace: true });
        return;
      case "assistant": {
        const sessionId = await options.openAssistant();
        if (!action.question) return;
        if (!sessionId) return offerCopy(action.question);
        const composer = useComposerStateStore.getState();
        const editor = composer.sessions[sessionId];
        if (editor && (editor.draft || editor.queuedDraftId || editor.attachments.length || editor.pasteParts.length)) {
          return offerCopy(action.question);
        }
        composer.setDraft(sessionId, action.question);
      }
    }
  });

  useEffect(() => {
    if (!id || !options.ready) return;
    // Allow a superseded navigation (or Strict Mode's first mount) to cancel before consuming the ID.
    const timer = window.setTimeout(() => {
      void receive(id).catch(() => toast.error(t("launcher.unavailable")));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [id, options.ready]);
}
