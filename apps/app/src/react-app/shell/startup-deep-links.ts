import {
  pushPendingDeepLinks,
} from "../../app/lib/deep-link-bridge";
import { subscribeDesktopDeepLinks } from "../../app/lib/desktop";
import { isDesktopRuntime } from "../../app/utils";

let started = false;

export function startDeepLinkBridge(): void {
  if (typeof window === "undefined" || started) return;
  started = true;

  if (!isDesktopRuntime()) {
    pushPendingDeepLinks(window, [window.location.href]);
    return;
  }

  void (async () => {
    try {
      await subscribeDesktopDeepLinks((urls) => {
        const other = urls.filter(raw => {
          let url:URL;
          try {url=new URL(raw);} catch {return true;}
          if (!["legalwork:","legalwork-dev:"].includes(url.protocol) || url.host!=="requests" || url.pathname!=="/chat") return true;
          const server=url.searchParams.get("server")??"",request=url.searchParams.get("request")??"";
          if (/^[a-z0-9][a-z0-9-]{0,79}$/.test(server) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request)) {
            window.location.hash="/requests?"+new URLSearchParams({server,request,action:"chat"});
          }
          return false;
        });
        pushPendingDeepLinks(window, other);
      });
    } catch {
      // ignore startup failures
    }
  })();
}
