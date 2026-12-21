import type { HostedTopUp, TopUpResult } from "@legalwork/types/usage-control";
import { responseUrl } from "./transport";

export function parseTopUpResult(value: unknown): TopUpResult {
  if (typeof value !== "object" || value === null || !("operationId" in value) ||
      typeof value.operationId !== "string" || !("status" in value)) throw new Error("response");
  if (value.status === "requires_confirmation" || value.status === "requires_client_confirmation") {
    if (!("amountCents" in value) || !("taxCents" in value) || !("totalCents" in value) ||
        typeof value.amountCents !== "number" || !Number.isSafeInteger(value.amountCents) || value.amountCents <= 0 ||
        typeof value.taxCents !== "number" || !Number.isSafeInteger(value.taxCents) || value.taxCents < 0 ||
        typeof value.totalCents !== "number" || !Number.isSafeInteger(value.totalCents) ||
        value.totalCents !== value.amountCents + value.taxCents) throw new Error("response");
    const quote = { operationId: value.operationId, amountCents: value.amountCents,
      taxCents: value.taxCents, totalCents: value.totalCents };
    if (value.status === "requires_confirmation") return { ...quote, status: value.status };
    if (!("clientSecret" in value) || typeof value.clientSecret !== "string" || !value.clientSecret ||
        !("publishableKey" in value) || typeof value.publishableKey !== "string" || !/^pk_(test|live)_/.test(value.publishableKey) ||
        !("paymentMethodId" in value) || typeof value.paymentMethodId !== "string" || !value.paymentMethodId.startsWith("pm_"))
      throw new Error("response");
    return { ...quote, status: value.status, clientSecret: value.clientSecret,
      publishableKey: value.publishableKey, paymentMethodId: value.paymentMethodId };
  }
  if (value.status === "paid" || value.status === "canceled" || value.status === "failed" || value.status === "processing")
    return { status: value.status, operationId: value.operationId };
  if (value.status === "requires_action" && "url" in value && typeof value.url === "string")
    return { status: value.status, operationId: value.operationId, url: value.url };
  throw new Error("response");
}

export function parseHostedTopUp(value: unknown): HostedTopUp {
  if (typeof value !== "object" || value === null || !("status" in value)) throw new Error("response");
  if (value.status === "none") return { status: "none" };
  if (!("operationId" in value) || typeof value.operationId !== "string" || !("amountCents" in value) ||
      typeof value.amountCents !== "number" || !Number.isSafeInteger(value.amountCents) || value.amountCents <= 0)
    throw new Error("response");
  const purchase = { operationId: value.operationId, amountCents: value.amountCents };
  if (value.status === "open") return { ...purchase, status: value.status, url: responseUrl(value) };
  if (value.status === "processing" || value.status === "failed" || value.status === "canceled")
    return { ...purchase, status: value.status };
  if (value.status === "paid" && "credited" in value && typeof value.credited === "boolean")
    return { ...purchase, status: value.status, credited: value.credited };
  throw new Error("response");
}
