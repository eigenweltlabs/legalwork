/** @jsxImportSource react */
"use client";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Check, Circle, CircleCheck, CircleDot, CircleX, CreditCard, ExternalLink, Loader2, Plus, RefreshCw } from "lucide-react";
import type {
  BillingPaymentDetails,
  HostedTopUp,
  SavedCard,
  TopUpResult,
  UsageControlView,
} from "@legalwork/types/usage-control";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@/components/ui/dialog";
import { responseUrl, type Run, type Text, type UsageTextKey, type UsageTransport } from "./transport";
import { parseHostedTopUp, parseTopUpResult } from "./top-up-result";
import { confirmSavedCardTopUp } from "./confirm-saved-card-top-up";
import { usageBlockMessageKey } from "./usage-block";
import { CHECKING_TOP_UP, checkConfirmedTopUp, checkFulfilledTopUp, usageIsAvailable, type TopUpRecovery } from "./usage-recovery";
import type { UsageLimitDetails } from "@legalwork/types/provider-usage-limit";
import { requestUsageBlockReason } from "./usage-recovery";
import { usageRequestMessageKey } from "./usage-block";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
const detailsSchema = {
  parse(value: unknown): BillingPaymentDetails {
    if (!record(value) || !Array.isArray(value.pendingTopUps))
      throw new Error("response");
    function parseCard(card: unknown): SavedCard | null {
      if (card === null) return null;
      if (
        !record(card) ||
        typeof card.id !== "string" ||
        typeof card.brand !== "string" ||
        typeof card.last4 !== "string" ||
        typeof card.expMonth !== "number" ||
        typeof card.expYear !== "number"
      )
        throw new Error("response");
      return {
        id: card.id,
        brand: card.brand,
        last4: card.last4,
        expMonth: card.expMonth,
        expYear: card.expYear,
      };
    }
    return {
      card: parseCard(value.card),
      pendingTopUps: value.pendingTopUps.map((item: unknown) => {
        if (
          !record(item) ||
          typeof item.operationId !== "string" ||
          typeof item.amountCents !== "number"
        )
          throw new Error("response");
        return { operationId: item.operationId, amountCents: item.amountCents };
      }),
    };
  },
};
const money = (cents: number) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "EUR",
  }).format(cents / 100);
type Props = { t: Text; run: Run; busy: boolean; transport: UsageTransport; trialUsage?: boolean };
function usePaymentDetails(transport: UsageTransport, refreshSignal?: unknown) {
  const [details, setDetails] = useState<BillingPaymentDetails | null>(null),
    [failed, setFailed] = useState(false);
  const reload = useCallback(
    () =>
      transport
        .write({ action: "paymentDetails" })
        .then((value) => {
          setDetails(detailsSchema.parse(value));
          setFailed(false);
        })
        .catch(() => {
          setFailed(true);
        }),
    [transport],
  );
  useEffect(() => {
    void reload();
  }, [reload, refreshSignal]);
  useEffect(() => {
    const refresh = () => { void reload(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [reload]);
  return { details, failed, reload };
}
function CardLabel({ card, t }: { card: SavedCard; t: Text }) {
  return (
    <div className="flex min-w-0 items-center gap-4">
      <div className="flex size-12 shrink-0 items-center justify-center rounded-xl border bg-background">
        <CreditCard className="size-6 text-muted-foreground" />
      </div>
      <div>
        <p className="text-sm font-medium">
          <span className="capitalize">{card.brand}</span> ···· {card.last4}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("limits.card_expires")} {String(card.expMonth).padStart(2, "0")}/
          {card.expYear}
        </p>
      </div>
    </div>
  );
}
function PaymentState({
  failed,
  t,
  reload,
}: {
  failed: boolean;
  t: Text;
  reload: () => Promise<void>;
}) {
  return failed ? (
    <div className="space-y-3">
      <p role="alert" className="text-sm text-muted-foreground">
        {t("limits.payment_load_error")}
      </p>
      <Button type="button" variant="outline" onClick={() => void reload()}>
        {t("limits.refresh")}
      </Button>
    </div>
  ) : (
    <p
      role="status"
      className="flex items-center gap-2 py-4 text-sm text-muted-foreground"
    >
      <Loader2 className="size-4 animate-spin" />
      {t("limits.payment_loading")}
    </p>
  );
}
export function CardTopUp(props: Props & {
  triggerSize?: "default" | "sm";
  triggerVariant?: "default" | "outline";
  hideTrigger?: boolean;
  returnLabel?: UsageTextKey;
  readyHint?: UsageTextKey;
  onRecoveryChange?: (recovery: TopUpRecovery) => void;
  /** Usage read while deciding whether another payment is needed. */
  onUsage?: (view: UsageControlView) => void;
  limit?: UsageLimitDetails | null;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [paidOperationId, setPaidOperationId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [checked, setChecked] = useState<{ operationId: string; recovery: TopUpRecovery } | null>(null);
  const [checking, setChecking] = useState(false);
  const recovery = checked?.operationId === paidOperationId ? checked.recovery : CHECKING_TOP_UP;
  // A purchase on Stripe's hosted page. Until it is paid, this dialog follows it
  // instead of offering a new payment; once paid it shares the card confirmation.
  const [hosted, setHosted] = useState<HostedTopUp | null>(null);
  const [tracking, setTracking] = useState(false);
  const [hostedAttempt, setHostedAttempt] = useState(0);
  const [hostedChecking, setHostedChecking] = useState(false);
  const [hostedFailed, setHostedFailed] = useState(false);
  const [stillOpen, setStillOpen] = useState(false);
  // Add credits always starts at the form: an unpaid earlier payment page stays
  // followed in the background, and paying again resumes or replaces it. Only a
  // payment already submitted is shown instead, since it can no longer be stopped.
  const [hostedAside, setHostedAside] = useState(false);
  const shownHosted = hostedAside && hosted?.status !== "processing" ? null : hosted;
  // Automatic checks stop after a while; a manual check resumes them. A return to the app checks once.
  const [hostedPaused, setHostedPaused] = useState(false);
  // walletCents: the organization's credits, once read (admins only).
  const [another, setAnother] = useState<{ amountCents: number; recent: boolean; walletCents?: number | null } | null>(null);
  const [lastAmountCents, setLastAmountCents] = useState<number | null>(null);
  const hostedOperationId = hosted && hosted.status !== "none" ? hosted.operationId : null;
  const awaitingPayment = hosted?.status === "open" || hosted?.status === "processing";
  const { transport, onRecoveryChange, onUsage, limit } = props;
  useEffect(() => {
    if (!paidOperationId) return;
    const operationId = paidOperationId;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    setChecked({ operationId, recovery: CHECKING_TOP_UP });
    async function check() {
      setChecking(true);
      const next = operationId === hostedOperationId
        ? await checkFulfilledTopUp(async () => {
          const status = parseHostedTopUp(await transport.write({ action: "checkoutStatus", operationId }));
          return status.status !== "paid" || !status.credited;
        }, transport.read, limit)
        : await checkConfirmedTopUp(
          operationId,
          async () => detailsSchema.parse(await transport.write({ action: "paymentDetails" })),
          transport.read,
          limit,
        );
      if (!active) return;
      setChecked({ operationId, recovery: next });
      if (next.status === "checking" && !next.refreshFailed && Date.now() - started < 30_000)
        timer = setTimeout(() => void check(), 1500);
      else setChecking(false);
    }
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [paidOperationId, attempt, transport, limit, hostedOperationId]);
  useEffect(() => {
    if (paidOperationId) onRecoveryChange?.(recovery);
  }, [paidOperationId, recovery, onRecoveryChange]);
  // While the buyer pays in the browser: check at once, on every return to the
  // app, and on a slowing schedule. Checks only read; they never start a payment.
  const followPayment = awaitingPayment && (open || tracking);
  useEffect(() => {
    if (!followPayment || !hostedOperationId) return;
    const operationId = hostedOperationId;
    let active = true, inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    setHostedPaused(false);
    async function check(returned: boolean) {
      if (inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      setHostedChecking(true);
      let next: HostedTopUp | null = null;
      try {
        next = parseHostedTopUp(await transport.write({ action: "checkoutStatus", operationId }));
      } catch { /* Shown below; the next check retries. */ }
      inFlight = false;
      if (!active) return;
      setHostedChecking(false);
      setHostedFailed(!next);
      if (next) setHosted(next);
      if (next?.status === "paid") setPaidOperationId(next.operationId);
      if (returned && next?.status === "open") setStillOpen(true);
      if (next && next.status !== "open" && next.status !== "processing") return;
      const delay = hostedCheckDelay(Date.now() - started);
      if (delay !== null) timer = setTimeout(() => void check(false), delay);
      else setHostedPaused(true);
    }
    void check(hostedAttempt > 0);
    const returned = () => void check(true);
    window.addEventListener("focus", returned);
    return () => { active = false; clearTimeout(timer); window.removeEventListener("focus", returned); };
  }, [followPayment, hostedOperationId, hostedAttempt, transport]);
  // Restores a purchase still under way after switching chats or restarting LegalWork.
  useEffect(() => {
    if (props.hideTrigger || props.trialUsage) return;
    let active = true;
    void transport.write({ action: "checkoutStatus" }).then((value) => {
      const latest = parseHostedTopUp(value);
      if (!active || latest.status === "none" || !hostedInProgress(latest)) return;
      setHosted(current => current ?? latest);
      if (latest.status === "paid") setPaidOperationId(current => current ?? latest.operationId);
    }).catch(() => {});
    return () => { active = false; };
  }, [transport, props.hideTrigger, props.trialUsage]);
  async function startCheckout(amountCents: number, confirmAdditional?: boolean) {
    const operationId = crypto.randomUUID();
    setLastAmountCents(amountCents);
    const result = await props.run({ action: "checkout", amountCents, operationId, confirmAdditional });
    let next: HostedTopUp;
    try {
      next = parseHostedTopUp(result);
    } catch {
      // A server without purchase tracking returns only the payment page.
      await transport.open(responseUrl(result));
      return;
    }
    if (next.status === "none") throw new Error("response");
    setAnother(null);
    setStillOpen(false);
    setHostedFailed(false);
    setHostedAside(false);
    // A manual check of an earlier page must not report this new one as unpaid.
    setHostedAttempt(0);
    // Instead of charging again, the server answers with a purchase paid moments ago.
    // Until its credits arrive, that purchase is followed like this one.
    if (next.status === "paid" && next.operationId !== operationId && next.credited) {
      setAnother({ amountCents, recent: true });
      void transport.read().then(view => {
        onUsage?.(view);
        setAnother(current => current && { ...current, walletCents: view.walletCents });
      }).catch(() => {});
      return;
    }
    setHosted(next);
    setTracking(true);
    if (next.status === "paid") setPaidOperationId(next.operationId);
    if (next.status === "open") await transport.open(next.url);
  }
  async function cancelHosted(operationId: string) {
    try {
      const next = parseHostedTopUp(await props.run({ action: "cancelCheckout", operationId }));
      setHosted(next);
      setStillOpen(false);
      if (next.status === "paid") setPaidOperationId(next.operationId);
    } catch { setHostedFailed(true); }
  }
  // Try again: the earlier purchase may have completed meanwhile, and credits
  // may have arrived another way. Only then does the payment form return.
  async function retryHosted(operationId: string) {
    setHostedChecking(true);
    setHostedFailed(false);
    try {
      const previous = parseHostedTopUp(await transport.write({ action: "checkoutStatus", operationId }));
      if (previous.status !== "failed" && previous.status !== "canceled") {
        setHosted(previous);
        if (previous.status === "paid") setPaidOperationId(previous.operationId);
        return;
      }
      const view = await transport.read();
      onUsage?.(view);
      setHosted(null);
      if (usageIsAvailable(view, limit)) setAnother({ amountCents: previous.amountCents, recent: false, walletCents: view.walletCents });
    } catch {
      setHostedFailed(true);
    } finally {
      setHostedChecking(false);
    }
  }
  const waiting = recovery.status === "checking";
  const recoveryBody = recovery.status === "ready" ? props.t(props.readyHint ?? "limits.topup_ready_hint")
    : recovery.status === "blocked" && recovery.view
      ? props.t(limit ? usageRequestMessageKey(requestUsageBlockReason(recovery.view, limit), recovery.view.isAdmin) : usageBlockMessageKey(recovery.view.me.blockedReason, recovery.view.isAdmin))
      : props.t(recovery.refreshFailed ? "limits.topup_refresh_error" : "limits.topup_paid_hint");
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (props.busy || confirming) return;
        if (value) {
          if (!waiting) setPaidOperationId(null);
          setAnother(null);
          setHostedAside(true);
          if (!hostedInProgress(hosted)) setHosted(null);
        }
        setOpen(value);
      }}
    >
      {!props.hideTrigger && <DialogTrigger render={<Button size={props.triggerSize} variant={props.triggerVariant} className="self-start" />}>
        {paidOperationId && waiting ? <CreditCard /> : <Plus />}
        {props.t(paidOperationId && waiting ? "limits.check_credits" : "limits.topup")}
      </DialogTrigger>}
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{props.t(paidOperationId ? waiting ? "limits.topup_paid" : "limits.credits_added"
            : another ? another.recent ? "limits.topup_again_recent_title" : "limits.topup_again_title" : shownHosted && shownHosted.status !== "none" ? HOSTED_TEXT[shownHosted.status].title : "limits.topup")}</DialogTitle>
          <DialogDescription>{props.t(paidOperationId ? "limits.topup_confirmed_hint"
            : another ? another.recent ? "limits.topup_again_recent" : "limits.topup_again_available"
            : shownHosted && shownHosted.status !== "none" ? HOSTED_TEXT[shownHosted.status].hint
            : props.trialUsage ? "limits.trial_topup_hint" : "limits.topup_hint")}</DialogDescription>
        </DialogHeader>
        {open && (paidOperationId ? <div className="space-y-4">
          <div role="status" className="flex items-start gap-3 rounded-xl border bg-muted/30 p-4">
            {waiting && checking ? <Loader2 className="mt-0.5 size-5 shrink-0 animate-spin" /> : <Check className="mt-0.5 size-5 shrink-0" />}
            <div className="space-y-1">
              <p className="text-sm font-medium">{props.t(waiting ? "limits.updating_credits" : recovery.status === "ready" ? "limits.credits_ready" : "limits.usage_attention")}</p>
              <p className="text-sm leading-relaxed text-muted-foreground">{recoveryBody}</p>
            </div>
          </div>
          {waiting && !checking && <Button variant="outline" className="w-full" onClick={() => setAttempt(value => value + 1)}>{props.t("limits.check_credits")}</Button>}
          <Button className="w-full" onClick={() => setOpen(false)}>{props.t(props.returnLabel ?? "limits.done")}</Button>
        </div> : another ? <div className="space-y-3">
          {typeof another.walletCents === "number" && <p role="status" className="flex items-center justify-between gap-3 rounded-xl border bg-muted/30 p-4 text-sm">
            <span className="text-muted-foreground">{props.t("limits.current_credits")}</span>
            <span className="font-medium">{money(another.walletCents)}</span>
          </p>}
          <Button className="w-full" onClick={() => setOpen(false)}>{props.t(props.returnLabel ?? "limits.done")}</Button>
          <Button variant="outline" className="h-auto min-h-9 w-full whitespace-normal py-2" disabled={props.busy}
            onClick={() => void startCheckout(another.amountCents, true).catch(() => setHostedFailed(true))}>
            {props.t("limits.add_another")} · {money(another.amountCents)}
          </Button>
          {hostedFailed && <p role="alert" className="text-sm text-destructive">{props.t("limits.action_error")}</p>}
        </div> : shownHosted && shownHosted.status !== "none" ? <HostedTopUpView hosted={shownHosted} t={props.t} busy={props.busy}
          checking={hostedChecking} paused={hostedPaused} failed={hostedFailed} stillOpen={stillOpen}
          onCheck={() => setHostedAttempt(value => value + 1)}
          onOpenPage={url => void transport.open(url)}
          onCancel={() => void cancelHosted(shownHosted.operationId)}
          onRetry={() => void retryHosted(shownHosted.operationId)}
          onClose={() => setOpen(false)} returnLabel={props.returnLabel ?? "limits.done"} />
        : <TopUpForm {...props} busy={props.busy || confirming} onConfirming={setConfirming} onPaid={setPaidOperationId}
          onCheckout={startCheckout} initialAmountCents={lastAmountCents} />)}
      </DialogContent>
    </Dialog>
  );
}
/** Purchases that may still charge or add credits: no new payment starts beside them. */
function hostedInProgress(hosted: HostedTopUp | null) {
  return hosted?.status === "open" || hosted?.status === "processing" || hosted?.status === "paid" && !hosted.credited;
}
/** Often while the buyer is likely paying, then less often; a return to the app checks at once. */
function hostedCheckDelay(elapsed: number) {
  return elapsed < 60_000 ? 2000 : elapsed < 5 * 60_000 ? 5000 : elapsed < 15 * 60_000 ? 15_000 : null;
}
const HOSTED_TEXT = {
  open: { title: "limits.hosted_open_title", hint: "limits.hosted_open_hint" },
  processing: { title: "limits.hosted_processing_title", hint: "limits.hosted_processing_hint" },
  paid: { title: "limits.topup_paid", hint: "limits.topup_paid_hint" },
  failed: { title: "limits.hosted_failed_title", hint: "limits.hosted_failed_hint" },
  canceled: { title: "limits.hosted_canceled_title", hint: "limits.hosted_canceled_hint" },
} satisfies Record<Exclude<HostedTopUp["status"], "none">, { title: UsageTextKey; hint: UsageTextKey }>;
function HostedTopUpView({ hosted, t, busy, checking, paused, failed, stillOpen, onCheck, onOpenPage, onCancel, onRetry, onClose, returnLabel }: {
  hosted: Exclude<HostedTopUp, { status: "none" }>;
  t: Text;
  busy: boolean;
  checking: boolean;
  paused: boolean;
  failed: boolean;
  stillOpen: boolean;
  onCheck: () => void;
  onOpenPage: (url: string) => void;
  onCancel: () => void;
  onRetry: () => void;
  onClose: () => void;
  returnLabel: UsageTextKey;
}) {
  const waiting = hosted.status === "open" || hosted.status === "processing" || hosted.status === "paid";
  const current = paused ? "paused" : "active";
  const amount = <p className="text-sm font-medium">{t("limits.hosted_amount")} · {money(hosted.amountCents)}</p>;
  return (
    <div className="space-y-4">
      {waiting ? <div role="status" className="space-y-3 rounded-xl border bg-muted/30 p-4">
        <div className="flex items-center justify-between gap-3">
          {amount}
          <Button size="sm" variant="ghost" className="-my-1 -mr-2 text-muted-foreground" disabled={busy} onClick={onCheck}>
            <RefreshCw />{t("limits.check_payment")}
          </Button>
        </div>
        <ol className="space-y-2">
          <PaymentStep state="done">{t("limits.hosted_step_opened")}</PaymentStep>
          <PaymentStep state={hosted.status === "paid" ? "done" : current}>
            {t(hosted.status === "processing" ? "limits.hosted_step_confirming" : "limits.hosted_step_paying")}
          </PaymentStep>
          <PaymentStep state={hosted.status === "paid" ? current : "todo"}>{t("limits.credits_added")}</PaymentStep>
        </ol>
        {hosted.status === "open" && stillOpen &&
          <p className="text-sm leading-relaxed text-muted-foreground">{t("limits.hosted_not_received")}</p>}
      </div> : <div role="status" className="flex items-center gap-3 rounded-xl border bg-muted/30 p-4">
        <CircleX className="size-5 shrink-0 text-muted-foreground" />{amount}
      </div>}
      {failed && <p role="alert" className="text-sm text-destructive">{t("limits.hosted_check_error")}</p>}
      {hosted.status === "open" ? <div className="space-y-2">
        <Button variant="outline" className="w-full" disabled={busy} onClick={() => onOpenPage(hosted.url)}>
          <ExternalLink />{t("limits.open_payment_page")}
        </Button>
        <Button variant="ghost" className="w-full" disabled={busy} onClick={onCancel}>{t("limits.cancel_topup")}</Button>
        <p className="text-center text-xs text-muted-foreground">{t("limits.cancel_topup_hint")}</p>
      </div> : <>
        {!waiting && <Button className="w-full" disabled={busy || checking} onClick={onRetry}>{t("limits.try_payment_again")}</Button>}
        <Button variant={waiting ? "default" : "outline"} className="w-full" onClick={onClose}>{t(returnLabel)}</Button>
      </>}
    </div>
  );
}
/** One step of a browser payment: done, under way (checked automatically or paused), or still to come. */
function PaymentStep({ state, children }: { state: "done" | "active" | "paused" | "todo"; children: ReactNode }) {
  const icon = state === "done" ? <CircleCheck className="size-4 shrink-0" />
    : state === "active" ? <Loader2 className="size-4 shrink-0 animate-spin" />
    : state === "paused" ? <CircleDot className="size-4 shrink-0" />
    : <Circle className="size-4 shrink-0 opacity-50" />;
  return (
    <li className={`flex items-center gap-2.5 text-sm ${state === "todo" ? "text-muted-foreground" : state === "done" ? "" : "font-medium"}`}>
      {icon}{children}
    </li>
  );
}
function TopUpForm({ t, run, busy, transport, onPaid, trialUsage, onConfirming, onCheckout, initialAmountCents }: Props & {
  onPaid: (operationId: string) => void;
  onConfirming: (value: boolean) => void;
  onCheckout: (amountCents: number) => Promise<void>;
  initialAmountCents: number | null;
}) {
  const { details, failed, reload } = usePaymentDetails(transport);
  const [value, setValue] = useState(initialAmountCents ? (initialAmountCents / 100).toFixed(initialAmountCents % 100 ? 2 : 0) : trialUsage ? "20" : "100"),
    [operationId, setOperationId] = useState(() => crypto.randomUUID()),
    [submitted, setSubmitted] = useState(false),
    [error, setError] = useState("");
  const [result, setResult] = useState<TopUpResult | null>(null);
  useEffect(() => {
    if (result?.status === "paid") onPaid(result.operationId);
  }, [result, onPaid]);
  async function execute(action: Parameters<Run>[0]) {
    setError("");
    setSubmitted(true);
    try {
      let next = parseTopUpResult(await run(action));
      if (next.status === "requires_client_confirmation") {
        if (action.action !== "resumeTopUp" || action.expectedTotalCents !== next.totalCents)
          throw new Error("top_up_confirmation_required");
        onConfirming(true);
        let confirmationError: unknown;
        try { await confirmSavedCardTopUp(next); } catch (err) { confirmationError = err; }
        next = parseTopUpResult(await run({ action: "resumeTopUp", operationId: next.operationId, preview: true }));
        if (next.status === "requires_client_confirmation") throw new Error("response");
        if (confirmationError && next.status === "requires_confirmation") throw confirmationError;
      }
      setResult(next);
      if (next.status === "paid") return next;
      if (next.status === "canceled") {
        setSubmitted(false);
        setOperationId(crypto.randomUUID());
      }
      await reload();
      return next;
    } catch (err) {
      setError(
        t(
          err instanceof Error && err.message.includes("payment_method_changed")
            ? "limits.payment_changed"
            : err instanceof Error && err.message.includes("top_up_quote_expired")
            ? "limits.topup_quote_expired"
            : "limits.topup_retry_hint",
        ),
      );
      if (err instanceof Error && err.message.includes("top_up_quote_expired")) {
        setResult(null); setOperationId(crypto.randomUUID());
      }
      setSubmitted(false);
      await reload();
    } finally {
      onConfirming(false);
    }
  }
  async function checkout(amountCents: number) {
    async function checkPayment() {
      const latest = detailsSchema.parse(await transport.write({ action: "paymentDetails" }));
      const previous = latest.pendingTopUps[0];
      if (!previous) return false;
      const next = await execute({ action: "resumeTopUp", operationId: previous.operationId, preview: true });
      return !next || (next.status !== "failed" && next.status !== "canceled");
    }
    setSubmitted(true);
    try {
      if (await checkPayment()) return;
      setResult(null);
      await onCheckout(amountCents);
    } catch (err) {
      if (err instanceof Error && err.message.includes("top_up_pending")) {
        try {
          if (await checkPayment()) return;
          setResult(null);
          await onCheckout(amountCents);
          return;
        } catch { /* Show the payment error below. */ }
      }
      setError(t("limits.action_error"));
    } finally { setSubmitted(false); }
  }
  if (result?.status === "paid")
    return (
      <p role="status" className="text-sm text-muted-foreground">{t("limits.topup_paid")}</p>
    );
  if (result?.status === "requires_confirmation")
    return (
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 rounded-xl border p-4 text-sm">
          <dt>{t("limits.usable_credits")}</dt><dd className="text-right">{money(result.amountCents)}</dd>
          <dt>{t("limits.tax")}</dt><dd className="text-right">{money(result.taxCents)}</dd>
          <dt className="font-semibold">{t("limits.total_charge")}</dt><dd className="text-right font-semibold">{money(result.totalCents)}</dd>
        </dl>
        {details?.card && <CardLabel card={details.card} t={t} />}
        <Button className="w-full" disabled={busy} onClick={() => void execute({
          action: "resumeTopUp", operationId: result.operationId, expectedTotalCents: result.totalCents, clientConfirmation: true,
        })}>{t("limits.confirm_topup")} · {money(result.totalCents)}</Button>
        <Button className="w-full" variant="outline" disabled={busy} onClick={() => {
          setResult(null); setSubmitted(false); setOperationId(crypto.randomUUID());
        }}>{t("limits.change_topup_amount")}</Button>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
    );
  if (result?.status === "failed" || result?.status === "processing")
    return (
      <div className="space-y-4">
        <p role="status" className="text-sm leading-relaxed text-muted-foreground">
          {t(result.status === "failed" ? "limits.card_declined" : "limits.payment_processing")}
        </p>
        {result.status === "failed" ? (
          <Button className="w-full" disabled={busy} onClick={() => {
            setResult(null); setSubmitted(false); setOperationId(crypto.randomUUID());
          }}>{t("limits.try_payment_again")}</Button>
        ) : (
          <Button className="w-full" disabled={busy} onClick={() => void execute({
            action: "resumeTopUp", operationId: result.operationId, preview: true,
          })}>{t("limits.check_payment")}</Button>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
    );
  if (result?.status === "requires_action")
    return (
      <div className="space-y-4">
        <p className="text-sm leading-relaxed text-muted-foreground">
          {t("limits.topup_verify_hint")}
        </p>
        <Button
          className="w-full"
          onClick={() => {
            const url = new URL(result.url);
            if (
              url.protocol === "https:" &&
              ["invoice.stripe.com", "hooks.stripe.com"].includes(url.hostname)
            )
              void transport.open(url.toString());
          }}
        >
          {t("limits.complete_payment")}
        </Button>
        <Button
          variant="outline"
          className="w-full"
          disabled={busy}
          onClick={() =>
            void execute({
              action: "resumeTopUp", preview: true,
              operationId: result.operationId,
            })
          }
        >
          {t("limits.check_payment")}
        </Button>
        <Button
          variant="ghost"
          className="w-full"
          disabled={busy}
          onClick={() =>
            void execute({
              action: "cancelTopUp",
              operationId: result.operationId,
            })
          }
        >
          {t("limits.cancel_topup")}
        </Button>
        <p className="text-xs text-muted-foreground">
          {t("limits.cancel_topup_hint")}
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  return (
    <form
      className="min-w-0 space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!details || busy || submitted) return;
        const raw = value.trim().replace(",", ".");
        const amountCents = Math.round(Number(raw) * 100);
        if (
          !/^\d+(\.\d{1,2})?$/.test(raw) ||
          amountCents < 2000 ||
          amountCents > 5_000_000
        ) {
          setError(t("limits.invalid_topup"));
          return;
        }
        if (details.card)
          void execute({
            action: "quoteTopUp",
            clientConfirmation: true,
            enableTrialUsage: trialUsage || undefined,
            operationId,
            amountCents,
            paymentMethodId: details.card.id,
          });
        else
          void (trialUsage ? run({ action: "paymentSetup" }) : checkout(amountCents)).catch(() => setError(t("limits.action_error")));
      }}
    >
      <fieldset disabled={busy || submitted} className="space-y-4">
        <div className="flex gap-2">
          {[20, 50, 100].map((preset) => (
            <Button
              key={preset}
              type="button"
              variant="choice"
              aria-pressed={value === String(preset)}
              className="flex-1"
              onClick={() => {
                setValue(String(preset));
                setOperationId(crypto.randomUUID());
              }}
            >
              {money(preset * 100)}
            </Button>
          ))}
        </div>
        <label className="grid gap-2 text-sm font-medium">
          {t("limits.topup_amount")}
          <Input
            name="amount"
            inputMode="decimal"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setOperationId(crypto.randomUUID());
            }}
            required
          />
        </label>
      </fieldset>
      {!details ? (
        <div className="flex min-h-28 items-center rounded-xl border bg-muted/20 p-4">
          <PaymentState failed={failed} t={t} reload={reload} />
        </div>
      ) : details.card ? (
        <div className="space-y-3 rounded-xl border bg-muted/20 p-4">
          <CardLabel card={details.card} t={t} />
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("limits.saved_card_charge_hint")}
          </p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t(trialUsage ? "limits.trial_card_required" : "limits.no_card_checkout")}
        </p>
      )}
      {trialUsage && <p className="text-xs leading-relaxed text-muted-foreground">{t("limits.trial_topup_permission")}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button
        type="submit"
        disabled={busy || submitted || !details}
        className="h-auto min-h-9 w-full whitespace-normal py-2"
      >
        <CreditCard />
        {!details || details.card
          ? t("limits.review_topup")
          : t(trialUsage ? "limits.change_card" : "limits.continue_checkout")}
        {(!details || details.card) &&
          ` · ${money(Math.round(Number(value.replace(",", ".")) * 100) || 0)}`}
      </Button>
      {trialUsage && details && !details.card && <Button type="button" variant="outline" className="w-full" onClick={() => void reload()}>{t("limits.refresh")}</Button>}
      {details?.card && !submitted && !trialUsage && (
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-9 w-full whitespace-normal py-2"
          disabled={busy}
          onClick={() => {
            const raw = value.trim().replace(",", ".");
            const amountCents = Math.round(Number(raw) * 100);
            if (
              !/^\d+(\.\d{1,2})?$/.test(raw) ||
              amountCents < 2000 ||
              amountCents > 5_000_000
            ) {
              setError(t("limits.invalid_topup"));
              return;
            }
            void (trialUsage ? run({ action: "paymentSetup" }) : checkout(amountCents)).catch(() => setError(t("limits.action_error")));
          }}
        >
          {t("limits.other_payment")}
        </Button>
      )}
      <p className="text-center text-xs text-muted-foreground">
        {t("limits.card_security")}
      </p>
    </form>
  );
}
