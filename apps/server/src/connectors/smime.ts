import { spawn } from "node:child_process";
import { ApiError } from "../errors.js";
import { windowsSmime } from "../windows-native/smime.js";

export type SmimeContent = {
  text: string; html: string; encrypted: boolean; signed: boolean;
  attachments: { filename: string; mimeType: string; content: Buffer }[];
};
type Decrypt = (envelopedData: Buffer) => Promise<Buffer>;

const MAX_SMIME_BYTES = 64 * 1024 * 1024;
const PKCS7_MIME = /^\s*application\/(?:x-)?pkcs7-mime\b/i;
const PKCS7_SIGNATURE = /^\s*application\/(?:x-)?pkcs7-signature\b/i;
const CMS_TYPES: Record<string, "enveloped" | "signed" | "auth-enveloped"> = {
  "2a864886f70d010703": "enveloped", // 1.2.840.113549.1.7.3
  "2a864886f70d010702": "signed", // 1.2.840.113549.1.7.2
  "2a864886f70d0109100117": "auth-enveloped", // 1.2.840.113549.1.9.16.1.23
};

const invalid = () => new ApiError(422, "smime_invalid", "This email's S/MIME content is damaged or uses a format LegalWork cannot read. Open it in Outlook.");

/** Whether a part is an S/MIME envelope (encrypted or opaque-signed) rather than readable content. */
export function isSmimePart(mimeType: string | null | undefined, filename?: string | null) {
  return PKCS7_MIME.test(mimeType ?? "") || /^smime\.p7m$/i.test(filename ?? "");
}

// A minimal BER reader for the CMS structures S/MIME uses, including the
// indefinite lengths and chunked OCTET STRINGs that mail clients produce.
type Node = { id: number; body: number; end: number; next: number };
function read(data: Buffer, offset: number, limit: number, depth = 0): Node {
  if (depth > 32 || offset + 2 > limit || (data[offset] & 0x1f) === 0x1f) throw invalid();
  const id = data[offset];
  let position = offset + 2;
  let length = data[offset + 1];
  if (length === 0x80) {
    if (!(id & 0x20)) throw invalid();
    for (let cursor = position; ; cursor = read(data, cursor, limit, depth + 1).next) {
      if (cursor + 2 > limit) throw invalid();
      if (data[cursor] === 0 && data[cursor + 1] === 0) return { id, body: position, end: cursor, next: cursor + 2 };
    }
  }
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 4 || position + count > limit) throw invalid();
    length = 0;
    for (const byte of data.subarray(position, position + count)) length = length * 256 + byte;
    position += count;
  }
  if (position + length > limit) throw invalid();
  return { id, body: position, end: position + length, next: position + length };
}

function children(data: Buffer, node: Node) {
  const items: Node[] = [];
  for (let cursor = node.body; cursor < node.end; cursor = items[items.length - 1].next) items.push(read(data, cursor, node.end));
  return items;
}

function octets(data: Buffer, node: Node | undefined, depth = 0): Buffer {
  if (node?.id === 0x04) return data.subarray(node.body, node.end);
  if (node?.id === 0x24 && depth < 8) return Buffer.concat(children(data, node).map(child => octets(data, child, depth + 1)));
  throw invalid();
}

export function cmsKind(data: Buffer) {
  const info = read(data, 0, data.length);
  const [type] = info.id === 0x30 ? children(data, info) : [];
  return type?.id === 0x06 ? CMS_TYPES[data.subarray(type.body, type.end).toString("hex")] ?? null : null;
}

/** The message inside opaque-signed data. The signature is not verified. */
export function signedContent(data: Buffer) {
  const [, wrapper] = children(data, read(data, 0, data.length));
  const [signedData] = wrapper?.id === 0xa0 ? children(data, wrapper) : [];
  const encapsulated = signedData?.id === 0x30 ? children(data, signedData).find(node => node.id === 0x30) : undefined;
  const [, content] = encapsulated ? children(data, encapsulated) : [];
  if (content?.id !== 0xa0) throw invalid();
  return octets(data, children(data, content)[0]);
}

// Windows errors (winerror.h) that call for another answer than a missing certificate.
const UNSUPPORTED = new Set([0x80091002 /* CRYPT_E_UNKNOWN_ALGO */, 0x80090008 /* NTE_BAD_ALGID */]);
const CANCELLED = new Set([1223 /* ERROR_CANCELLED */, 0x800704c7, 0x8010006e /* SCARD_W_CANCELLED_BY_USER */, 0x80090036 /* NTE_USER_CANCELLED */]);

function windowsFailure(error: unknown) {
  if (!(error instanceof Error && "code" in error && typeof error.code === "number")) return unavailable();
  const code = error.code >>> 0;
  console.warn(`[connectors] S/MIME decryption failed (0x${code.toString(16)})`);
  // CRYPT_E_UNEXPECTED_MSG_TYPE and the ASN.1 decoding errors (0x800931xx).
  if (code === 0x8009200a || code >>> 8 === 0x800931) return invalid();
  if (UNSUPPORTED.has(code)) return new ApiError(422, "smime_unsupported", "This email uses an S/MIME encryption method LegalWork cannot decrypt. Open it in Outlook.");
  if (CANCELLED.has(code)) return new ApiError(422, "smime_cancelled", "Windows did not unlock your S/MIME key. Ask again, then enter your smart card PIN or key password when Windows asks.");
  return new ApiError(422, "smime_no_certificate", "No certificate on this computer can decrypt this email. Install the S/MIME certificate Outlook uses, including its private key, for your Windows user, then try again.");
}
const unavailable = () => new ApiError(422, "smime_unavailable", "Windows could not start S/MIME decryption on this computer. Open the email in Outlook.");

function run(command: string, args: string[], input: Buffer) {
  return new Promise<{ code: number | null; stdout: Buffer }>((resolve, reject) => {
    // macOS finds the login keychain through HOME, which LegalWork may point at its own folder.
    // Without HOME it uses the account's real home folder.
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, HOME: undefined } });
    const stdout: Buffer[] = [];
    let size = 0;
    // Leave time to allow keychain access or unlock a smart card.
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_SMIME_BYTES * 2) child.kill(); else stdout.push(chunk); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(stdout) }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** Decrypt with the user's own certificate on this computer. The private key never leaves its store. */
export async function decryptEnvelopedData(data: Buffer): Promise<Buffer> {
  if (process.platform === "win32") {
    const smime = windowsSmime();
    if (!smime) throw unavailable();
    return smime.decrypt(data).catch((error: unknown) => { throw windowsFailure(error); });
  }
  if (process.platform === "darwin") {
    const result = await run("/usr/bin/security", ["cms", "-D"], data).catch(() => undefined);
    if (result?.code === 0) return result.stdout;
    throw new ApiError(422, "smime_no_certificate", "No certificate in your keychain can decrypt this email. Add your S/MIME certificate with its private key to the login keychain and allow access when macOS asks, then try again.");
  }
  throw new ApiError(422, "smime_unavailable", "Encrypted email can only be decrypted when LegalWork runs on the Windows or Mac computer that has your S/MIME certificate.");
}

function bytes(content: ArrayBuffer | Uint8Array | string) {
  if (typeof content === "string") throw invalid();
  return content instanceof ArrayBuffer ? Buffer.from(content) : Buffer.from(content);
}

/** Unwrap S/MIME layers (encrypted, opaque-signed, or both) and return the readable message.
 * Clear-signed messages are already readable; their signature part is omitted. A signed document
 * such as Vertrag.pdf.p7m is an ordinary attachment, never a layer. */
export async function openSmime(mime: Buffer, decrypt: Decrypt = decryptEnvelopedData): Promise<SmimeContent> {
  if (mime.length > MAX_SMIME_BYTES) throw new ApiError(413, "smime_too_large", "This email is too large to open in LegalWork. Open it in Outlook.");
  const { default: PostalMime } = await import("postal-mime");
  let encrypted = false, signed = false;
  for (let layer = 0; layer < 5; layer++) {
    // Email content is untrusted: a parser failure means a damaged email, never a server error.
    const email = await PostalMime.parse(mime, { attachmentEncoding: "arraybuffer", maxNestingDepth: 32, maxHeadersSize: 256 * 1024 }).catch(() => { throw invalid(); });
    const type = email.headers.find(header => header.key === "content-type")?.value ?? "";
    const [part] = email.attachments;
    if (!part || !(PKCS7_MIME.test(type) || (!email.text && !email.html && email.attachments.length === 1 && isSmimePart(null, part.filename)))) {
      // Only the signature of the message itself is omitted: the last part of a multipart/signed message.
      const last = email.attachments[email.attachments.length - 1];
      const clearSigned = /^\s*multipart\/signed\b/i.test(type) && !!last && PKCS7_SIGNATURE.test(last.mimeType);
      const attachments = clearSigned ? email.attachments.slice(0, -1) : email.attachments;
      return { text: email.text ?? "", html: email.html ?? "", encrypted, signed: signed || clearSigned,
        attachments: attachments.map(item => ({ filename: item.filename ?? "attachment", mimeType: item.mimeType, content: bytes(item.content) })) };
    }
    let data = bytes(part.content);
    // Some clients send the CMS structure as base64 text inside the part.
    if (data[0] !== 0x30) data = Buffer.from(data.toString("latin1").replace(/-----[^-]*-----|\s/g, ""), "base64");
    const kind = cmsKind(data);
    if (kind === "auth-enveloped") throw new ApiError(422, "smime_unsupported", "This email uses AES-GCM S/MIME encryption, which LegalWork cannot decrypt yet. Open it in Outlook.");
    if (!kind) throw invalid();
    if (kind === "signed") signed = true; else encrypted = true;
    mime = kind === "signed" ? signedContent(data) : await decrypt(data);
  }
  throw invalid();
}

/** Read a whole message, up to the size LegalWork opens. */
export async function responseBuffer(response: Response) {
  const tooLarge = () => new ApiError(413, "smime_too_large", "This email is too large to open in LegalWork. Open it in Outlook.");
  if (Number(response.headers.get("Content-Length")) > MAX_SMIME_BYTES) { await response.body?.cancel(); throw tooLarge(); }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  try {
    for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
      size += chunk.value.byteLength;
      if (size > MAX_SMIME_BYTES) { await reader?.cancel(); throw tooLarge(); }
      chunks.push(chunk.value);
    }
  } finally { reader?.releaseLock(); }
  return Buffer.concat(chunks, size);
}
