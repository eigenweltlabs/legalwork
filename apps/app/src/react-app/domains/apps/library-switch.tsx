import { useNavigate } from "react-router-dom";

import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { integrationsRoute } from "../../shell/workspace-routes";

const PLACES = { apps: "/apps", integrations: integrationsRoute() } as const;
export type LibraryPlace = keyof typeof PLACES;
const ORDER: readonly LibraryPlace[] = ["apps", "integrations"];

/**
 * The switch at the top of the App library: its apps, or the integrations.
 * Both are pages of the library, so the switch changes what is listed and
 * nothing else; a member looking for one among the other still finds it.
 */
export function LibrarySwitch({ current, className }: { current: LibraryPlace; className?: string }) {
  const navigate = useNavigate();
  return (
    <nav aria-label={t("apps.switch.label")} className={cn("grid grid-cols-2 gap-0.5 rounded-lg bg-foreground/[0.06] p-0.5", className)}>
      {ORDER.map((place) => (
        <button key={place} type="button" aria-current={place === current ? "page" : undefined}
          onClick={() => { if (place !== current) navigate(PLACES[place]); }}
          className={cn(
            "h-7 min-w-0 truncate rounded-md px-2 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
            place === current ? "bg-background text-foreground ring-1 ring-border/70" : "text-muted-foreground hover:text-foreground",
          )}>
          {t(place === "apps" ? "apps.switch.apps" : "sidebar.integrations")}
        </button>
      ))}
    </nav>
  );
}
