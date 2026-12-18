/** Versioned wire contract shared by the platform and LegalWork. Money is EUR cents. */
export type UsageRequestKind = "temporary" | "recurring" | "upgrade";
export type UsageRequestView = {
  id: string;
  userId: string;
  name: string;
  kind: UsageRequestKind;
  amountCents: number;
  approvedCents: number | null;
  reason: string;
  status: string;
  month: string;
  decisionNote: string | null;
  createdAt: string;
};
export type MemberUsageView = {
  availableMicros?: number;
  requestLimitReason?: import("./provider-usage-limit").UsageLimitDetails["reason"];
  userId: string;
  name: string;
  email: string | null;
  role: string;
  plan: "sync" | "plus" | "pro" | "max" | "none";
  allowanceCents: number;
  remainingCents: number;
  baseExtraLimitCents: number;
  extraLimitCents: number;
  extraUsedCents: number;
  extraRemainingCents: number;
  inheritsLimit: boolean;
  resetsAt: string;
  extraResetsAt: string;
  blockedReason: string | null;
};
export type MemberPlanTarget =
  | {
      kind: "invite";
      email: string;
      plan: "sync" | "plus" | "pro" | "max";
      role: "org:member" | "org:admin";
    }
  | {
      kind: "plan";
      userId: string;
      plan: "sync" | "plus" | "pro" | "max" | "none";
      role?: "org:member" | "org:admin";
      limitCents?: number | null;
      requestId?: string;
      note?: string;
    }
  | { kind: "remove"; userId: string }
  | { kind: "revoke"; invitationId: string };
export type MemberPlanQuote = {
  quoteId: string;
  amountCents: number;
  recurringAmountCents: number;
  billingInterval: "month" | "year";
  paymentMethodRequired?: boolean;
};
export type TrialSubscriptionQuote = {
  recurringAmountCents: number;
  seatCount: number;
  quoteId: string;
  amountCents: number;
  billingInterval: "month" | "year";
};
export type TrialSubscriptionResult = TrialSubscriptionQuote |
  { status: "paid" | "processing" | "canceled"; quoteId: string } |
  { status: "requires_payment"; quoteId: string; url: string };
export type UsageControlView = {
  trial?: { endsAt: string } | null;
  invitations?: {
    id: string;
    email: string;
    role: string;
    plan: "sync" | "plus" | "pro" | "max" | "none";
    createdAt: string;
  }[];
  pendingMemberChanges?: (MemberPlanQuote & { target: MemberPlanTarget; hostedPayment?: boolean })[];
  version: 1;
  enabled: boolean;
  isAdmin: boolean;
  canManageUsage?: boolean;
  me: MemberUsageView;
  members: MemberUsageView[];
  requests: UsageRequestView[];
  walletCents: number | null;
  orgExtraUsedCents: number | null;
  orgExtraLimitCents: number | null;
  extraEnabled: boolean;
  defaultExtraLimitCents: number;
  seats: { sync?: number; plus: number; pro: number };
  billingInterval: "month" | "year";
};
export type UsageControlAction =
  | { action: "trialSubscription"; preview: boolean; quoteId?: string; expectedAmountCents?: number }
  | { action: "resumeTrialSubscription" | "cancelTrialSubscription"; quoteId: string }
  | { action: "increaseLimit"; scope: "personal" | "organization"; limitCents: number }
  | { action: "enableExtraUsage" }
  | { action: "paymentDetails" }
  | { action: "paymentSetup" }
  | {
      action: "topUp" | "quoteTopUp";
      enableTrialUsage?: boolean;
      operationId: string;
      /** Usable credits for quoteTopUp; confirmed total for legacy topUp. */
      amountCents: number;
      paymentMethodId: string;
      /** This client can confirm an invoiced purchase with Stripe.js. */
      clientConfirmation?: boolean;
    }
  | { action: "cancelTopUp"; operationId: string }
  | { action: "resumeTopUp"; operationId: string; preview?: boolean; expectedTotalCents?: number; clientConfirmation?: boolean }
  | {
      action: "memberChange";
      target: MemberPlanTarget;
      preview: boolean;
      quoteId?: string;
      expectedAmountCents?: number;
      hostedPayment?: boolean;
    }
  | { action: "resumeMemberChange"; quoteId: string }
  | { action: "cancelMemberChange"; quoteId: string }
  | { action: "memberRole"; userId: string; role: "org:member" | "org:admin" }
  | {
      action: "request";
      kind: UsageRequestKind;
      amountCents: number;
      reason: string;
    }
  | {
      action: "decide";
      requestId: string;
      approve: boolean;
      amountCents: number;
      note: string;
    }
  | { action: "budget"; userId: string; limitCents: number | null }
  | { action: "seat"; userId: string; plan: "sync" | "plus" | "pro" | "max" | "none" }
  | {
      action: "settings";
      enabled: boolean;
      monthlyLimitCents: number | null;
      defaultLimitCents: number;
    }
  // operationId tracks the hosted purchase (HostedTopUp); older servers ignore it.
  | { action: "checkout"; amountCents: number; operationId?: string; confirmAdditional?: boolean }
  | { action: "checkoutStatus"; operationId?: string }
  | { action: "cancelCheckout"; operationId: string }
  | {
      action: "purchaseSeats";
      plan: "sync" | "plus" | "pro" | "max";
      quantity: number;
      preview: boolean;
      expectedAmountCents?: number;
      quoteId?: string;
    };

export type SavedCard = {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
};
export type BillingPaymentDetails = {
  card: SavedCard | null;
  pendingTopUps: { operationId: string; amountCents: number }[];
};
/** A top-up paid on Stripe's hosted Checkout page. Without operationId,
 * checkoutStatus reports the organization's latest one from the last day. */
export type HostedTopUp =
  | { status: "none" }
  | { status: "open"; operationId: string; amountCents: number; url: string }
  | { status: "processing" | "failed" | "canceled"; operationId: string; amountCents: number }
  | { status: "paid"; operationId: string; amountCents: number; credited: boolean };
export type TopUpResult =
  | { status: "requires_confirmation"; operationId: string; amountCents: number; taxCents: number; totalCents: number }
  | { status: "requires_client_confirmation"; operationId: string; amountCents: number; taxCents: number; totalCents: number;
      clientSecret: string; publishableKey: string; paymentMethodId: string }
  | {
      status: "paid" | "canceled" | "failed" | "processing";
      operationId: string;
    }
  | { status: "requires_action"; operationId: string; url: string };
