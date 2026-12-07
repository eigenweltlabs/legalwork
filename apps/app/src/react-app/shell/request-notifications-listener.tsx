import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { desktopNotificationShow } from "@/app/lib/desktop";
import { createLegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { requestsStartupOptions } from "../domains/connections/eigenwelt-entitlements";
import { resolveLegalworkConnection } from "./legalwork-connection";
import { useDetachedWindow } from "./use-detached-window";

const pollInterval = 120_000;

export function RequestNotificationsListener() {
  const detached = useDetachedWindow();
  const navigate = useNavigate();
  const navigation = useRef(navigate);
  useEffect(() => { navigation.current = navigate; }, [navigate]);
  const {data:account} = useQuery(requestsStartupOptions());
  const org = account?.orgId;
  const user = account?.userId;

  useEffect(() => {
    if (detached || !org || !user) return;
    const prefix = "request-assigned:" + org + ":" + user + ":";
    const checkpoint = "legalwork:request-assignments:v1:" + org + ":" + user;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    function open(event: Event) {
      const id = (event as CustomEvent<{id?:string}>).detail?.id;
      if (!id?.startsWith(prefix)) return;
      const [server, request] = id.slice(prefix.length).split(":");
      if (server && request) navigation.current("/requests?" + new URLSearchParams({server,request}));
    }
    async function poll() {
      if (running || controller.signal.aborted) return;
      running = true;
      clearTimeout(timer);
      let delay = pollInterval;
      try {
        const connection = await resolveLegalworkConnection();
        if (!connection.resolvedHostToken || connection.source !== "desktop-runtime") {delay=10_000; return;}
        const client = createLegalworkServerClient({baseUrl:connection.normalizedBaseUrl,token:connection.resolvedToken,hostToken:connection.resolvedHostToken});
        const query = new URLSearchParams({org:org!,user:user!});
        const after = localStorage.getItem(checkpoint);
        if (after) query.set("after",after);
        const page = await client.clientRequestAssignments(query, controller.signal);
        for (const item of page.assignments) {
          if (controller.signal.aborted) return;
          const shown = await desktopNotificationShow({
            id:prefix + item.server + ":" + item.id,
            title:t("requests.notify_assigned"), body:item.subject,
          });
          if (!shown) return;
          localStorage.setItem(checkpoint,item.sequence);
        }
        if (controller.signal.aborted) return;
        localStorage.setItem(checkpoint,page.cursor);
        if (page.hasMore) delay=0;
      } catch {
        // Keep the checkpoint through service outages and resume from it on reconnect.
      } finally {
        running=false;
        if (!controller.signal.aborted) timer=setTimeout(()=>void poll(),delay);
      }
    }
    const reconnect = () => void poll();
    window.addEventListener("legalwork:desktop-notification-click",open);
    window.addEventListener("online",reconnect);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("online",reconnect);
      window.removeEventListener("legalwork:desktop-notification-click",open);
    };
  },[detached,org,user]);
  return null;
}
