import { EIGENWELT_BOOTSTRAP_PLATFORM_URL } from "@legalwork/types/eigenwelt-deployment";
/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  CreditCard,
  ExternalLink,
  Loader2,
  LogOut,
  RefreshCw,
  Sparkles,
  Users,
  WifiOff,
} from "lucide-react";
import { Button, Card } from "@legalwork/ui/react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "@/components/ui/sonner";
import { currentLocale, t } from "@/i18n";
import { openDesktopUrl } from "@/app/lib/desktop";
import {
  eigenweltPlanWithoutModels,
  eigenweltTrialState,
  isEigenweltEntitledStatus,
} from "@/app/lib/eigenwelt-trial";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { ProviderIcon } from "@/react-app/design-system/provider-icon";
import {
  eigenweltBillingUrl,
  eigenweltEntitlementsQueryKey,
  hasEigenweltFeature,
  reconnectEigenweltIfOffline,
  useEigenweltEntitlements,
} from "@/react-app/domains/connections/eigenwelt-entitlements";

import {
  LayoutSection,
  LayoutSectionItem,
  LayoutSectionItemDescription,
  LayoutSectionItemHeader,
  LayoutSectionItemHeaderActions,
  LayoutSectionItemTitle,
  LayoutStack,
} from "../settings-layout";

/**
 * The single source of truth for the Eigenweltlabs connection in the desktop
 * app. This is an account/identity surface — NOT a model provider. Signing in
 * here provisions the firm's models under the hood, but the connection is
 * viewed from this tab (plan, read-only usage and sign in / sign out), never
 * from the "Connect a model provider" flow. Billing and member management
 * open the platform.
 */
export type EigenweltAccountViewProps = {
  legalworkClient: LegalworkServerClient | null;
  workspaceId: string | null;
  /** True when the `eigenwelt` provider is connected in this workspace. */
  connected: boolean;
  /** True when the LegalWork server is up (sign-in runs through it). */
  serverConnected: boolean;
  onStartSignIn: () => Promise<{ authorizeUrl: string; sessionId: string }>;
  onWaitSignIn: (
    sessionId: string,
    opts?: { cancelled?: () => boolean },
  ) => Promise<{ connected: boolean; cancelled?: boolean; message?: string }>;
  /** `force` signs out even while changes made here have not reached the firm. */
  onDisconnect: (options?: { force?: boolean }) => Promise<void>;
  /** Re-pull the gateway model list into the provider (no re-auth). */
  onRefreshModels?: () => Promise<{ modelCount: number; changed: boolean }>;
  disconnecting: boolean;
  /** False when the connected account serves no models yet (login still valid). */
  hasModels?: boolean;
  /** Current number of models the eigenwelt provider serves. */
  modelCount?: number;
};

/** The exact allowance reset in the app’s language and local time zone. */
function formatUsageResetDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  try {
    return new Intl.DateTimeFormat(currentLocale(), {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(at));
  } catch {
    return new Date(at).toISOString();
  }
}

export function EigenweltAccountView({
  legalworkClient,
  workspaceId,
  connected,
  serverConnected,
  onStartSignIn,
  onWaitSignIn,
  onDisconnect,
  onRefreshModels,
  disconnecting,
  hasModels = true,
  modelCount = 0,
}: EigenweltAccountViewProps) {
  const queryClient = useQueryClient();
  const entitlementsQuery = useEigenweltEntitlements({
    client: legalworkClient,
    workspaceId,
    enabled: connected,
  });
  const account = entitlementsQuery.data?.account ?? null;
  const entitlements = entitlementsQuery.data?.entitlements ?? null;
  const platformURL = entitlementsQuery.data?.platformURL ?? null;
  const usageQuery = useQuery({
    queryKey: ["eigenwelt-account-usage", platformURL, account?.orgId, account?.userId],
    enabled: Boolean(connected && serverConnected && legalworkClient && workspaceId && account),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    retry: false,
    queryFn: async () => {
      if (!legalworkClient || !workspaceId) return null;
      return legalworkClient.eigenweltUsage(workspaceId);
    },
  });
  const memberUsage = usageQuery.data?.enabled ? usageQuery.data.me : null;
  const billingUrl = eigenweltBillingUrl(platformURL);
  const membersUrl = `${(platformURL ?? EIGENWELT_BOOTSTRAP_PLATFORM_URL).replace(/\/+$/, "")}/members`;
  const learnMoreUrl = `${(platformURL ?? EIGENWELT_BOOTSTRAP_PLATFORM_URL).replace(/\/+$/, "")}/pricing`;

  const orgManagement = hasEigenweltFeature(entitlements, "org_management");

  const [connecting, setConnecting] = useState(false);
  // Bumping this token cancels an in-flight sign-in wait (e.g. on unmount).
  const waitTokenRef = useRef(0);
  useEffect(() => () => void ++waitTokenRef.current, []);
  // Opening the account while offline is a good moment to look again at once.
  useEffect(() => reconnectEigenweltIfOffline(), []);

  const signIn = async () => {
    if (!serverConnected) {
      toast.error(t("providers.not_connected"));
      return;
    }
    setConnecting(true);
    const token = ++waitTokenRef.current;
    try {
      const { authorizeUrl, sessionId } = await onStartSignIn();
      await openDesktopUrl(authorizeUrl);
      const result = await onWaitSignIn(sessionId, {
        cancelled: () => waitTokenRef.current !== token,
      });
      if (result.connected) {
        toast.success(result.message ?? t("providers.connected_named", { name: "Eigenwelt" }));
        await entitlementsQuery.refetch();
      }
    } catch (error) {
      if (waitTokenRef.current === token) {
        toast.error(error instanceof Error ? error.message : t("providers.oauth_failed"));
      }
    } finally {
      if (waitTokenRef.current === token) setConnecting(false);
    }
  };

  // Changes made on this computer that could not be pushed before signing
  // out: the one thing about syncing the user has to decide on, because the
  // sign-out removes the firm's tasks from this computer and them with it.
  const [pendingSignOut, setPendingSignOut] = useState<number | null>(null);

  const disconnect = async (options?: { force?: boolean }) => {
    try {
      await onDisconnect(options);
      setPendingSignOut(null);
      toast.success(t("account.disconnected"));
    } catch (error) {
      if (error instanceof LegalworkServerError && error.code === "tasks_pending") {
        const details = error.details;
        const pending =
          typeof details === "object" && details !== null && "pending" in details ? Number(details.pending) : NaN;
        setPendingSignOut(Number.isFinite(pending) && pending > 0 ? pending : 1);
        return;
      }
      toast.error(error instanceof Error ? error.message : t("account.disconnect_failed"));
    }
  };

  const [refreshing, setRefreshing] = useState(false);
  const refreshAccount = async () => {
    if (!onRefreshModels || !legalworkClient || !workspaceId) return;
    setRefreshing(true);
    try {
      const [entitlementsResult, modelsResult, usageResult] = await Promise.allSettled([
        legalworkClient.eigenweltEntitlements(workspaceId, { refresh: true }),
        onRefreshModels(),
        usageQuery.refetch({ throwOnError: true }),
      ]);

      if (entitlementsResult.status === "fulfilled") {
        queryClient.setQueryData(
          eigenweltEntitlementsQueryKey(),
          entitlementsResult.value,
        );
      }
      if (entitlementsResult.status === "rejected") throw entitlementsResult.reason;
      if (modelsResult.status === "rejected") throw modelsResult.reason;
      if (usageResult.status === "rejected") throw usageResult.reason;

      const { modelCount: count, changed } = modelsResult.value;
      if (count === 0) toast(t("account.refresh_none"));
      else if (changed) toast.success(t("account.refresh_loaded", { count: String(count) }));
      else toast.success(t("account.refresh_uptodate", { count: String(count) }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("account.refresh_failed"));
    } finally {
      setRefreshing(false);
    }
  };
  const refreshButton = onRefreshModels ? (
    <Button variant="secondary" size="sm" disabled={refreshing} onClick={() => void refreshAccount()}>
      {refreshing ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
      {t("account.refresh")}
    </Button>
  ) : null;

  // ---- Disconnected: sign-in surface -------------------------------------
  if (!connected) {
    return (
      <section className="w-full max-w-3xl space-y-6">
        <Card variant="elevated" padding="lg" className="space-y-5">
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
              <ProviderIcon providerId="eigenwelt" size={22} />
            </span>
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-brand">
                <Sparkles className="size-3.5" /> {t("account.eyebrow")}
              </div>
              <h3 className="text-md font-semibold text-ink">{t("account.connect_title")}</h3>
              <p className="text-sm text-subtext">{t("account.connect_body")}</p>
            </div>
          </div>

          <ul className="space-y-2">
            {[
              t("account.benefit_models"),
              t("firm_hub.locked_feature_workflows"),
              t("firm_hub.locked_feature_integrations"),
            ].map((feature) => (
              <li key={feature} className="flex items-start gap-2 text-sm text-subtext">
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                <span>{feature}</span>
              </li>
            ))}
          </ul>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" size="sm" disabled={connecting || !serverConnected} onClick={() => void signIn()}>
              {connecting ? <Loader2 className="size-4 animate-spin" /> : <ProviderIcon providerId="eigenwelt" size={16} />}
              {connecting ? t("account.connecting") : t("account.sign_in")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void openDesktopUrl(learnMoreUrl)}>
              {t("firm_hub.learn_more")} <ExternalLink className="size-3.5" />
            </Button>
          </div>

          {!serverConnected ? (
            <p className="text-xs text-subtext">{t("account.server_required")}</p>
          ) : null}
        </Card>
      </section>
    );
  }

  // ---- Connected: grouped settings rows -----------------------------------
  // The platform keeps `plan` after cancellation (status gates access), so
  // only show the plan name while the subscription actually grants it.
  const planActive = Boolean(
    entitlements?.plan && isEigenweltEntitledStatus(entitlements.subscriptionStatus),
  );
  // The plan ids are the marketed names ("plus", "pro"), so capitalizing is
  // the whole translation.
  const planValue =
    planActive && entitlements?.plan
      ? entitlements.plan.charAt(0).toUpperCase() + entitlements.plan.slice(1)
      : t("account.plan_inactive");
  const modelsIncluded = hasEigenweltFeature(entitlements, "premium_models");
  const syncPlan = memberUsage ? memberUsage.plan === "sync" : entitlements?.plan === "sync";
  const includedUsagePercent = memberUsage && memberUsage.allowanceCents > 0
    ? Math.min(100, Math.max(0, Math.round(100 * (memberUsage.allowanceCents - memberUsage.remainingCents) / memberUsage.allowanceCents)))
    : entitlements?.usage.usedPercent;
  // When the seat's included usage resets, e.g. "Mon, Sep 7" (platforms that
  // send no reset time show the percentage alone).
  const usageResetsOn = formatUsageResetDate(memberUsage?.resetsAt ?? entitlements?.usage.resetsAt);
  const creditUsageResetsOn = formatUsageResetDate(memberUsage?.extraResetsAt);
  const money = new Intl.NumberFormat(currentLocale(), { style: "currency", currency: "EUR" });
  const planWithoutModels = eigenweltPlanWithoutModels(entitlements);
  const trial = eigenweltTrialState(entitlements);
  const trialText =
    trial.kind === "active"
      ? trial.daysLeft === 0
        ? t("account.trial_ends_today")
        : trial.daysLeft === 1
          ? t("account.trial_ends_in_one")
          : t("account.trial_ends_in", { days: String(trial.daysLeft) })
      : null;

  return (
    <LayoutStack>
      <LayoutSection>
        {/* Who is signed in. */}
        <LayoutSectionItem>
          <LayoutSectionItemHeader>
            <LayoutSectionItemTitle>
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
                <ProviderIcon providerId="eigenwelt" size={15} />
              </span>
              <span className="truncate">
                {account?.userName ?? account?.userEmail ?? t("account.connected_title")}
              </span>
            </LayoutSectionItemTitle>
            {account?.userName && account.userEmail ? (
              <LayoutSectionItemDescription>{account.userEmail}</LayoutSectionItemDescription>
            ) : null}
            {entitlementsQuery.data?.offline ? (
              <LayoutSectionItemDescription>
                <span role="status" className="flex items-center gap-2">
                  <WifiOff className="size-3" aria-hidden="true" />
                  {t("account.offline")} {t("account.offline_description")}
                </span>
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto p-0"
                  disabled={entitlementsQuery.isFetching}
                  onClick={() => reconnectEigenweltIfOffline()}
                >
                  {t("account.offline_try_again")}
                </Button>
              </LayoutSectionItemDescription>
            ) : entitlementsQuery.data?.reconnecting ? (
              <LayoutSectionItemDescription>
                <span role="status" className="flex items-center gap-2">
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  {t("account.reconnecting")} {t("account.reconnecting_description")}
                </span>
              </LayoutSectionItemDescription>
            ) : null}
            <LayoutSectionItemHeaderActions>
              <Button variant="secondary" size="sm" disabled={disconnecting} onClick={() => void disconnect()}>
                {disconnecting ? <Loader2 className="size-4 animate-spin" /> : <LogOut className="size-4" />}
                {t("account.sign_out")}
              </Button>
              <AlertDialog open={pendingSignOut !== null} onOpenChange={(open) => (open ? undefined : setPendingSignOut(null))}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{t("account.sign_out_pending_title")}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {t("account.sign_out_pending_body", { count: pendingSignOut ?? 0 })}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t("account.sign_out_keep")}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void disconnect({ force: true })}>
                      {t("account.sign_out_anyway")}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </LayoutSectionItemHeaderActions>
          </LayoutSectionItemHeader>
        </LayoutSectionItem>

        {/* The firm this sign-in belongs to. */}
        {account ? (
          <LayoutSectionItem>
            <LayoutSectionItemHeader>
              <LayoutSectionItemTitle>
                <span className="truncate">{account.orgName}</span>
              </LayoutSectionItemTitle>
              <LayoutSectionItemDescription>
                {t("account.organization")}
                {entitlements ? ` · ${t("firm_hub.seats", { seats: String(entitlements.seats) })}` : ""}
              </LayoutSectionItemDescription>
              {orgManagement ? (
                <LayoutSectionItemHeaderActions>
                  <Button variant="secondary" size="sm" onClick={() => void openDesktopUrl(membersUrl)}>
                    <Users className="size-4" /> {t("firm_hub.members")} <ExternalLink className="size-3.5" />
                  </Button>
                </LayoutSectionItemHeaderActions>
              ) : null}
            </LayoutSectionItemHeader>
          </LayoutSectionItem>
        ) : null}

        <LayoutSectionItem>
          <LayoutSectionItemHeader>
            <LayoutSectionItemTitle>{t("account.plan_label")}</LayoutSectionItemTitle>
            {trialText ? (
              <LayoutSectionItemDescription>{trialText}</LayoutSectionItemDescription>
            ) : null}
            <LayoutSectionItemHeaderActions>
              <span className={planActive ? "text-sm text-foreground" : "text-sm text-muted-foreground"}>
                {planValue}
              </span>
              <Button variant="secondary" size="sm" onClick={() => void openDesktopUrl(billingUrl)}>
                <CreditCard className="size-4" /> {t("firm_hub.billing")} <ExternalLink className="size-3.5" />
              </Button>
            </LayoutSectionItemHeaderActions>
          </LayoutSectionItemHeader>
        </LayoutSectionItem>

        {entitlements && (modelsIncluded || syncPlan) ? (
          <LayoutSectionItem>
            <LayoutSectionItemHeader>
              <LayoutSectionItemTitle>
                {t("account.included_usage")}
              </LayoutSectionItemTitle>
              {syncPlan ? (
                <LayoutSectionItemDescription>{t("account.usage_not_included")}</LayoutSectionItemDescription>
              ) : usageResetsOn ? (
                <LayoutSectionItemDescription>
                  {t("firm_hub.usage_resets", { date: usageResetsOn })}
                </LayoutSectionItemDescription>
              ) : null}
              {!syncPlan && <LayoutSectionItemHeaderActions>
                <span className="text-sm text-muted-foreground">
                  {t(
                    entitlements.usage.window === "month"
                      ? "firm_hub.usage_this_month"
                      : entitlements.usage.window === "week"
                        ? "firm_hub.usage_this_week"
                        : "firm_hub.usage_today",
                    { percent: String(includedUsagePercent) },
                  )}
                </span>
              </LayoutSectionItemHeaderActions>}
            </LayoutSectionItemHeader>
          </LayoutSectionItem>
        ) : null}

        {memberUsage && memberUsage.plan !== "none" ? (
          <LayoutSectionItem>
            <LayoutSectionItemHeader>
              <LayoutSectionItemTitle>{t("account.credit_usage")}</LayoutSectionItemTitle>
              {creditUsageResetsOn ? (
                <LayoutSectionItemDescription>
                  {t("firm_hub.usage_resets", { date: creditUsageResetsOn })}
                </LayoutSectionItemDescription>
              ) : null}
              <LayoutSectionItemHeaderActions>
                <span className="text-sm tabular-nums text-muted-foreground">
                  {usageQuery.isError ? t("account.usage_unavailable") : t("account.credit_usage_amount", {
                    used: money.format(memberUsage.extraUsedCents / 100),
                    limit: money.format(memberUsage.extraLimitCents / 100),
                  })}
                </span>
              </LayoutSectionItemHeaderActions>
            </LayoutSectionItemHeader>
          </LayoutSectionItem>
        ) : null}

        <LayoutSectionItem>
          <LayoutSectionItemHeader>
            <LayoutSectionItemTitle>{t("account.models_label")}</LayoutSectionItemTitle>
            {planWithoutModels ? (
              <LayoutSectionItemDescription>{t("account.models_not_in_plan")}</LayoutSectionItemDescription>
            ) : !hasModels ? (
              <LayoutSectionItemDescription>{t("account.no_models")}</LayoutSectionItemDescription>
            ) : null}
            <LayoutSectionItemHeaderActions>
              <span className="text-sm text-muted-foreground">
                {modelCount === 1
                  ? t("account.models_count_one", { count: String(modelCount) })
                  : t("account.models_count_other", { count: String(modelCount) })}
              </span>
              {refreshButton}
            </LayoutSectionItemHeaderActions>
          </LayoutSectionItemHeader>
        </LayoutSectionItem>
      </LayoutSection>

      {/* Trial lapsed: the paid models are gone until they subscribe. */}
      {trial.kind === "ended" ? (
        <Card variant="elevated" padding="lg" className="space-y-3">
          <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-warning">
            <CreditCard className="size-3.5" /> {t("account.trial_ended_eyebrow")}
          </div>
          <p className="text-sm text-subtext">{t("account.trial_ended_body")}</p>
          <div>
            <Button variant="primary" size="sm" onClick={() => void openDesktopUrl(billingUrl)}>
              <CreditCard className="size-4" /> {t("account.trial_ended_cta")}
            </Button>
          </div>
        </Card>
      ) : null}
    </LayoutStack>
  );
}
