// Bounded JSON bodies and schema validation in the `{code, message}` error envelope.
// Shared by the control plane and the data service.

import { z } from "zod";
import { IntakeError } from "./errors.ts";
import { HubRequestBodyError, readLimitedJson } from "../hub/request.ts";

export const UuidSchema = z.string().uuid();

// --- Request bodies ---------------------------------------------------------

/** Config bodies are small; a triage prompt is the only long field. */
export const INTAKE_MAX_JSON_BYTES = 64 * 1024;

/**
 * JSON in, bounded, in the intake error envelope. The reader itself is shared
 * with the hub routes (lib/hub-request): it refuses an oversized body without
 * buffering it first, which is the part worth not writing twice.
 */
export async function readIntakeJson(
  req: Request,
  maxBytes: number = INTAKE_MAX_JSON_BYTES,
): Promise<unknown> {
  try {
    return await readLimitedJson(req, maxBytes);
  } catch (err) {
    if (err instanceof HubRequestBodyError) {
      throw new IntakeError(
        err.status,
        err.status === 413 ? "too_large" : "invalid_request",
        err.message,
      );
    }
    throw err;
  }
}

/**
 * A multipart upload, refused as soon as it passes `maxBytes`: what arrives is
 * counted while it streams, so a body without a Content-Length (or with a
 * false one) is never held in memory whole.
 */
export async function readLimitedForm(req: Request, maxBytes: number): Promise<FormData> {
  const tooLarge = () => new IntakeError(413, "too_large", "upload exceeds this endpoint's size limit");
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let read = 0;
  const reader = req.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  try {
    return await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    throw new IntakeError(400, "invalid_request", "expected multipart/form-data");
  }
}

/** Validate against a schema or fail with the contract's 400. */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new IntakeError(400, "invalid_request", `invalid ${what}`);
  }
  return parsed.data;
}
