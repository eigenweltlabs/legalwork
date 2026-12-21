/** @jsxImportSource react */
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { HostedTopUp, UsageControlAction, UsageControlView } from "@legalwork/types/usage-control";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { t } = await import("../src/i18n");
const { CardTopUp } = await import("../src/react-app/domains/connections/usage-control/payment-components");
const { usageLimitFixture } = await import("../src/react-app/design-system/usage-limit-fixture");

const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_test";

/** A synthetic Model API: no account, payment or Stripe call is made. */
function platform(initial: HostedTopUp = { status: "none" }) {
  const usage: UsageControlView = usageLimitFixture("pro", true, "eigenwelt").usage;
  usage.me.blockedReason = "wallet_empty";
  usage.walletCents = 0;
  const opened: string[] = [];
  const actions: UsageControlAction[] = [];
  const state = { purchase: initial, usage, opened, actions };
  const write = async (action: UsageControlAction): Promise<unknown> => {
    state.actions.push(action);
    if (action.action === "paymentDetails") return { card: null, pendingTopUps: [] };
    if (action.action === "checkoutStatus") return state.purchase;
    if (action.action === "cancelCheckout" && state.purchase.status === "open")
      return state.purchase = { status: "canceled", operationId: action.operationId, amountCents: state.purchase.amountCents };
    if (action.action === "checkout" && action.operationId)
      return state.purchase = { status: "open", operationId: action.operationId, amountCents: action.amountCents, url: CHECKOUT_URL };
    throw new Error(`Unexpected ${action.action}`);
  };
  const transport = { read: async () => structuredClone(state.usage), write, open: (url: string) => { state.opened.push(url); } };
  return { state, transport };
}
function fund(view: UsageControlView) {
  view.me.blockedReason = null;
  view.me.extraRemainingCents = 10_000;
  view.walletCents = 10_000;
}
const euros = (cents: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "EUR" }).format(cents / 100);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const button = (label: string) => [...(document.querySelector("[role=\"dialog\"]") ?? document).querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.startsWith(label));
async function click(label: string) {
  const target = button(label);
  if (!target) throw new Error(`Missing button ${label}: ${document.body.textContent}`);
  await act(async () => { target.click(); });
  await settle();
}
const returnToApp = async () => { await act(async () => { window.dispatchEvent(new window.Event("focus")); }); await settle(); };

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => { await unmount?.(); unmount = null; document.body.innerHTML = ""; });
async function render(server: ReturnType<typeof platform>) {
  const recoveries: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const view = createRoot(container);
  await act(async () => view.render(<CardTopUp transport={server.transport} run={server.transport.write} busy={false} t={t}
    returnLabel="limits.back_to_chat" onRecoveryChange={(recovery) => recoveries.push(recovery.status)} />));
  unmount = () => act(async () => view.unmount());
  await settle();
  return { recoveries, text: () => document.body.textContent ?? "" };
}

test("a Checkout payment is followed from the browser to its credits, without a second payment", async () => {
  const server = platform();
  const view = await render(server);
  await click(t("limits.topup"));
  await click(t("limits.continue_checkout"));
  expect(server.state.opened).toEqual([CHECKOUT_URL]);
  expect(view.text()).toContain(t("limits.hosted_open_title"));
  expect(view.text()).toContain(t("limits.hosted_step_paying"));
  expect(button(t("limits.continue_checkout"))).toBeUndefined();

  // The buyer returns before paying: nothing arrived, and the same page can be reopened.
  await returnToApp();
  expect(view.text()).toContain(t("limits.hosted_not_received"));
  await click(t("limits.open_payment_page"));
  expect(server.state.opened).toEqual([CHECKOUT_URL, CHECKOUT_URL]);

  // Paid, then credited: the same confirmation as a saved card.
  if (server.state.purchase.status !== "open") throw new Error("Missing purchase");
  const { operationId } = server.state.purchase;
  server.state.purchase = { status: "paid", operationId, amountCents: 10_000, credited: false };
  await returnToApp();
  expect(view.text()).toContain(t("limits.topup_paid"));
  expect(view.recoveries.at(-1)).toBe("checking");
  server.state.purchase = { status: "paid", operationId, amountCents: 10_000, credited: true };
  fund(server.state.usage);
  // The confirmation keeps checking by itself, as it does for a saved card.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1700)); });
  expect(view.text()).toContain(t("limits.credits_added"));
  expect(view.recoveries.at(-1)).toBe("ready");
  expect(server.state.actions.filter((action) => action.action === "checkout")).toHaveLength(1);
});

test("Add credits starts at the form again while an earlier payment page is unpaid", async () => {
  const server = platform();
  const view = await render(server);
  await click(t("limits.topup"));
  await click(t("limits.continue_checkout"));
  await click(t("common.close"));
  await click(t("limits.topup"));
  expect(view.text()).toContain(t("limits.topup_hint"));
  expect(view.text()).not.toContain(t("limits.hosted_step_paying"));
  // Paying again goes through the server, which resumes or replaces the unpaid page.
  await click(t("limits.continue_checkout"));
  expect(view.text()).toContain(t("limits.hosted_step_paying"));
  expect(server.state.actions.filter((action) => action.action === "checkout")).toHaveLength(2);
  expect(server.state.opened).toEqual([CHECKOUT_URL, CHECKOUT_URL]);
});

test("Try again after a canceled payment asks first when credits are already available", async () => {
  const server = platform();
  const view = await render(server);
  await click(t("limits.topup"));
  await click(t("limits.continue_checkout"));
  await click(t("limits.cancel_topup"));
  expect(view.text()).toContain(t("limits.hosted_canceled_title"));

  fund(server.state.usage);
  await click(t("limits.try_payment_again"));
  expect(view.text()).toContain(t("limits.topup_again_available"));
  expect(view.text()).toContain(`${t("limits.current_credits")}${euros(10_000)}`);
  expect(server.state.actions.filter((action) => action.action === "checkout")).toHaveLength(1);
  await click(t("limits.add_another"));
  const checkouts = server.state.actions.filter((action) => action.action === "checkout");
  expect(checkouts).toHaveLength(2);
  expect(checkouts[1]).toMatchObject({ amountCents: 10_000, confirmAdditional: true });
});

test("Try again with an empty balance returns to the form with the same amount", async () => {
  const server = platform();
  const view = await render(server);
  await click(t("limits.topup"));
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input[name="amount"]');
    if (!input) throw new Error("Missing amount");
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "50");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await click(t("limits.continue_checkout"));
  await click(t("limits.cancel_topup"));
  await click(t("limits.try_payment_again"));
  expect(view.text()).toContain(t("limits.continue_checkout"));
  expect(document.querySelector<HTMLInputElement>('input[name="amount"]')?.value).toBe("50");
});

test("the server's recent payment stops a new checkout until the buyer confirms", async () => {
  const server = platform();
  server.transport.write = async (action) => {
    server.state.actions.push(action);
    if (action.action === "paymentDetails") return { card: null, pendingTopUps: [] };
    if (action.action === "checkout" && !action.confirmAdditional)
      return { status: "paid", operationId: "earlier-purchase", amountCents: 10_000, credited: true };
    if (action.action === "checkout") return { status: "open", operationId: action.operationId, amountCents: action.amountCents, url: CHECKOUT_URL };
    return { status: "none" };
  };
  const view = await render(server);
  await click(t("limits.topup"));
  await click(t("limits.continue_checkout"));
  expect(server.state.opened).toEqual([]);
  expect(view.text()).toContain(t("limits.topup_again_recent_title"));
  expect(view.text()).toContain(t("limits.topup_again_recent"));
  // Credits from that payment may already be used up: the dialog shows what is left.
  expect(view.text()).toContain(`${t("limits.current_credits")}${euros(0)}`);
  await click(t("limits.add_another"));
  expect(server.state.opened).toEqual([CHECKOUT_URL]);
});

test("a payment still in progress is restored after switching chats and is never offered again", async () => {
  const server = platform({ status: "processing", operationId: "earlier-purchase", amountCents: 10_000 });
  const view = await render(server);
  // The chat keeps its usual button; it opens the payment in progress.
  await click(t("limits.topup"));
  expect(view.text()).toContain(t("limits.hosted_processing_hint"));
  expect(button(t("limits.continue_checkout"))).toBeUndefined();
  expect(server.state.actions.some((action) => action.action === "checkout")).toBe(false);
});

test("a new payment page is not reported as unpaid after a manual check of an earlier one", async () => {
  const server = platform();
  const view = await render(server);
  await click(t("limits.topup"));
  await click(t("limits.continue_checkout"));
  await click(t("limits.check_payment"));
  await click(t("limits.cancel_topup"));
  await click(t("limits.try_payment_again"));
  await click(t("limits.continue_checkout"));
  expect(view.text()).toContain(t("limits.hosted_step_paying"));
  expect(view.text()).not.toContain(t("limits.hosted_not_received"));
});

test("an earlier payment whose credits have not arrived is followed instead of offering another", async () => {
  const server = platform();
  const earlier: HostedTopUp = { status: "paid", operationId: "earlier-purchase", amountCents: 10_000, credited: false };
  server.transport.write = async (action) => {
    server.state.actions.push(action);
    if (action.action === "paymentDetails") return { card: null, pendingTopUps: [] };
    if (action.action === "checkout") return earlier;
    if (action.action === "checkoutStatus") return action.operationId ? earlier : { status: "none" };
    throw new Error(`Unexpected ${action.action}`);
  };
  const view = await render(server);
  await click(t("limits.topup"));
  await click(t("limits.continue_checkout"));
  expect(view.text()).toContain(t("limits.topup_paid"));
  expect(button(t("limits.add_another"))).toBeUndefined();
  expect(server.state.opened).toEqual([]);
});
