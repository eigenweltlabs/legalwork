import { useQuery } from "@tanstack/react-query";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { DEFAULT_NAV_ORDER, isFixedNavKey, type FixedNavKey, type ShellNavKey } from "../../shell/shell-config";
import { timeTrackingProfile } from "../back-office/time-tracking-profile";
import { useOrgPolicyForbids } from "../connections/org-policy";
import { useRequestsAvailable } from "../requests/requests-access";
import { SIDEBAR_ITEMS } from "../session/sidebar/sidebar-customization";

/** A rail entry of LegalWork's own that the member chooses: everything but the fixed ones. */
export type BuiltinAppKey = Exclude<ShellNavKey, FixedNavKey>;

const DESCRIPTIONS = {
  navAssistant: "apps.builtin.assistant",
  navFiles: "apps.builtin.files",
  navCalendar: "apps.builtin.calendar",
  navTasks: "apps.builtin.tasks",
  navRecorder: "apps.builtin.recorder",
  navWikis: "apps.builtin.wikis",
  navEvaluations: "apps.builtin.evaluations",
  navTimeTracking: "apps.builtin.time_tracking",
  navRequests: "apps.builtin.requests",
} satisfies Record<BuiltinAppKey, string>;

export type BuiltinApp = { key: BuiltinAppKey; labelKey: string; descriptionKey: string };

/**
 * LegalWork's own apps in their default order, as the App library and
 * onboarding offer them. `config[key]` says whether one is on the rail; its
 * icon is `SIDEBAR_ITEMS[key].icon` (the Assistant shows its avatar instead).
 * Home, Projects, Workflows, Scheduled and Back Office are no apps: they are
 * always on the rail.
 */
export const BUILTIN_APPS: BuiltinApp[] = DEFAULT_NAV_ORDER.flatMap((key) => (isFixedNavKey(key) ? [] : [{
  key,
  labelKey: SIDEBAR_ITEMS[key].label,
  descriptionKey: DESCRIPTIONS[key],
}]));

/**
 * The built-in entries this member cannot use right now: what the firm
 * switched off, time tracking where it is not enabled, and Requests without
 * access to them. The rail leaves them out whatever the member chose, so
 * nothing should offer them either.
 */
export function useUnavailableBuiltinApps(client: LegalworkServerClient | null, workspaceId = ""): Partial<Record<ShellNavKey, boolean>> {
  const tracking = useQuery(timeTrackingProfile(client));
  const requests = useRequestsAvailable(client, workspaceId);
  return {
    navRecorder: useOrgPolicyForbids("recorder.allow"),
    navEvaluations: useOrgPolicyForbids("evaluations.allow"),
    navTimeTracking: tracking.data?.enabled === false,
    navRequests: !requests,
  };
}
