/** @jsxImportSource react */
import { useEffect } from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { OwDotTicker } from "./dot-ticker";

/** The page draws the same frame before the app has loaded (public/startup-view.js). */
export const STATIC_START_VIEW_ID = "lw-startup-static";

export function takeOverStaticStartView() {
  document.getElementById(STATIC_START_VIEW_ID)?.remove();
}

/** A placeholder bar. The frame is as grey as bg-muted, so the bars take the rail's hover tone. */
function Bar({ className }: { className: string }) {
  return <Skeleton className={`bg-foreground/10 ${className}`} />;
}

const RAIL_SLOT = "flex size-9 items-center justify-center";
const ROW = "flex h-8 items-center px-3";
const ROW_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-3/5", "w-1/2", "w-2/5"];

/**
 * The app's own frame, empty, shown while LegalWork starts: icon rail, sidebar
 * and work area in the place and size they have in the running app. It shows
 * no saved content. Keep the markup the same as public/startup-view.js.
 */
export function StartupSkeleton({ sidebarOpen, sidebarWidth, message }: { sidebarOpen: boolean; sidebarWidth: number; message: string }) {
  // Start-up measurements read when this frame was first on screen.
  // The page's own frame is replaced one frame after this one is on screen.
  useEffect(() => { requestAnimationFrame(() => { performance.mark("legalwork:startup-shell"); requestAnimationFrame(takeOverStaticStartView); }); }, []);

  return (
    <div className="lw-window-frame flex min-w-0 flex-1 flex-col" data-startup-skeleton="true">
      <div className="lw-workspace-shell flex min-h-0 flex-1" data-sidebar-visible={sidebarOpen}>
        <div className="flex w-[var(--lw-window-left-rail-width)] shrink-0 flex-col items-center gap-1.5 px-1 py-2" aria-hidden="true">
          {[0, 1, 2, 3, 4].map(slot => <div key={slot} className={RAIL_SLOT}><Bar className="size-[18px]" /></div>)}
          <div className="mt-auto flex shrink-0 flex-col items-center gap-1.5 pt-4">
            {[0, 1].map(slot => <div key={slot} className={RAIL_SLOT}><Bar className="size-[18px]" /></div>)}
          </div>
        </div>
        {sidebarOpen && <div className="lw-chat-sidebar flex shrink-0 flex-col" style={{ width: sidebarWidth, borderRightColor: "var(--lw-border)" }} aria-hidden="true">
          <div className="flex items-center gap-2.5 px-5 py-2"><Bar className="size-8" /><Bar className="h-4 w-24" /></div>
          <div className="px-2 pb-3 pt-2"><Bar className="h-8" /></div>
          <div className="px-2 pt-1">
            <div className={ROW}><Bar className="h-3 w-16" /></div>
            {ROW_WIDTHS.map((width, row) => <div key={row} className={ROW}><Bar className={`h-3.5 ${width}`} /></div>)}
          </div>
        </div>}
        <div className="lw-session-workspace flex min-w-0 flex-1">
          <div className="lw-workspace-surface flex min-w-0 flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
            <OwDotTicker size="md" />
            <div className="min-h-5 text-[12px] leading-5 text-dls-secondary">{message}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
