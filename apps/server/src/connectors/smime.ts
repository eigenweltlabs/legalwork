import { spawn, type StdioOptions } from "node:child_process";
import { ApiError } from "../errors.js";
import { windowsSmime } from "../windows-native/smime.js";

/** A signature: CMS signed data, with the signed bytes when they travel beside it (clear-signed email). */
type SignedLayer = { signedData: Buffer; content?: Buffer };
export type SmimeContent = {
  text: string; html: string; encrypted: boolean; signed: boolean;
  /** The sender's address, lowercased, to compare with the signing certificate. */
  from: string | null;
  /** Each signature, outermost first. */
  signatures: SignedLayer[];
  attachments: { filename: string; mimeType: string; content: Buffer }[];
};
export type SmimeSignature = { verified: boolean; signer: string | null; problem?: string; note?: string };
/** The operating system's verdict on one signature. */
export type SignatureCheck = "good" | "revocation_unknown" | "changed" | "untrusted" | "expired" | "revoked" | "no_certificate" | "unsupported" | "failed" | "unavailable";
type Decrypt = (envelopedData: Buffer) => Promise<Buffer>;
type Verify = (signedData: Buffer, content?: Buffer) => Promise<SignatureCheck>;

const MAX_SMIME_BYTES = 64 * 1024 * 1024;
const PKCS7_MIME = /^\s*application\/(?:x-)?pkcs7-mime\b/i;
const PKCS7_SIGNATURE = /^\s*application\/(?:x-)?pkcs7-signature\b/i;
const CLEAR_SIGNED = /^\s*multipart\/signed\b[^]*pkcs7-signature/i;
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

/** Whether a message's Content-Type is S/MIME: an envelope, or clear-signed with an S/MIME signature. */
export function isSmimeMessage(contentType: string | null | undefined) {
  return isSmimePart(contentType) || CLEAR_SIGNED.test(contentType ?? "");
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

const value = (data: Buffer, node: Node) => data.subarray(node.body, node.end);
const same = (data: Buffer, a: Node | undefined, b: Node | undefined) => !!a && !!b && a.id === b.id && value(data, a).equals(value(data, b));
const OIDS = { commonName: "550403", emailAddress: "2a864886f70d010901", subjectKeyId: "551d0e", altName: "551d11", keyUsage: "551d0f", extKeyUsage: "551d25",
  emailProtection: "2b06010505070304", anyExtendedKeyUsage: "551d2500" };

function text(data: Buffer, node: Node) {
  // BMPString is UTF-16 big-endian; the other string types S/MIME certificates use are UTF-8 compatible.
  return node.id === 0x1e ? Buffer.from(value(data, node)).swap16().toString("utf16le") : value(data, node).toString("utf8");
}

function time(data: Buffer, node: Node | undefined) {
  if (!node) return null;
  const match = /^(\d{2}|\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.\d+)?Z$/.exec(value(data, node).toString("latin1"));
  // UTCTime has two-digit years, GeneralizedTime four.
  if (!match || (node.id === 0x17) !== (match[1].length === 2)) return null;
  const year = Number(match[1]) + (match[1].length === 4 ? 0 : Number(match[1]) < 50 ? 2000 : 1900);
  return Date.UTC(year, Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? 0));
}

/** The signing certificate's name, email addresses, validity and whether it may sign email, found by the
 * first signer's identifier among the certificates the signature carries. Null when it is not there, cannot
 * be read, or more than one certificate matches: the operating system might then check another one. */
function signerCertificate(data: Buffer) {
  try {
    const [, wrapper] = children(data, read(data, 0, data.length));
    const [content] = wrapper?.id === 0xa0 ? children(data, wrapper) : [];
    const fields = content?.id === 0x30 ? children(data, content) : [];
    const certificates = fields.find(node => node.id === 0xa0);
    const signerInfos = fields[fields.length - 1];
    const [signerInfo] = signerInfos?.id === 0x31 ? children(data, signerInfos) : [];
    const [, signer] = signerInfo?.id === 0x30 ? children(data, signerInfo) : [];
    if (!certificates || !signer) return null;
    // The signer is named by IssuerAndSerialNumber, or by [0] SubjectKeyIdentifier.
    const [signerIssuer, signerSerial] = signer.id === 0x30 ? children(data, signer) : [];
    const found = [];
    for (const certificate of children(data, certificates)) {
      const tbs = children(data, children(data, certificate)[0]);
      const [serial, , issuer, validity, subject] = tbs[0]?.id === 0xa0 ? tbs.slice(1) : tbs;
      const extensions = new Map<string, Node>();
      const explicit = tbs.find(node => node.id === 0xa3);
      const [extensionList] = explicit ? children(data, explicit) : [];
      for (const extension of extensionList ? children(data, extensionList) : []) {
        const [id, ...rest] = children(data, extension);
        const content = rest[rest.length - 1];
        if (id?.id === 0x06 && content?.id === 0x04) extensions.set(value(data, id).toString("hex"), read(data, content.body, content.end));
      }
      const keyId = extensions.get(OIDS.subjectKeyId);
      const matches = signer.id === 0x30 ? same(data, signerIssuer, issuer) && same(data, signerSerial, serial)
        : signer.id === 0x80 && !!keyId && value(data, signer).equals(value(data, keyId));
      if (!matches) continue;
      const attributes = children(data, subject).flatMap(set => children(data, set)).map(attribute => children(data, attribute));
      const attribute = (oid: string) => attributes.filter(([id]) => id && value(data, id).toString("hex") === oid).map(([, item]) => text(data, item));
      const altName = extensions.get(OIDS.altName);
      const emails = [...(altName ? children(data, altName).filter(name => name.id === 0x81).map(name => text(data, name)) : []), ...attribute(OIDS.emailAddress)];
      const [notBefore, notAfter] = children(data, validity).map(node => time(data, node));
      // RFC 8550 4.4: key usage, if present, allows digital signatures or non-repudiation; extended key
      // usage, if present, includes email protection.
      const keyUsage = extensions.get(OIDS.keyUsage), extKeyUsage = extensions.get(OIDS.extKeyUsage);
      const usages = extKeyUsage ? children(data, extKeyUsage).map(item => value(data, item).toString("hex")) : null;
      // Key usage is a BIT STRING: its first byte counts unused bits, the next holds digitalSignature (0x80) and nonRepudiation (0x40).
      const signs = !keyUsage || (keyUsage.id === 0x03 && keyUsage.end > keyUsage.body + 1 && (data[keyUsage.body + 1] & 0xc0) !== 0);
      const signsEmail = signs && (!usages || usages.includes(OIDS.emailProtection) || usages.includes(OIDS.anyExtendedKeyUsage));
      found.push({ name: attribute(OIDS.commonName)[0] ?? null, emails: [...new Set(emails.map(email => email.trim().toLowerCase()))], notBefore, notAfter, signsEmail });
    }
    return found.length === 1 ? found[0] : null;
  } catch { /* An unreadable certificate is reported as missing. */ }
  return null;
}

const PROBLEMS: Record<Exclude<SignatureCheck, "good" | "revocation_unknown">, string> = {
  changed: "The email was changed after it was signed, or its signature is damaged.",
  untrusted: "The sender's certificate is not trusted on this computer: it was not issued by a certificate authority this computer trusts, or it was revoked.",
  expired: "The sender's certificate has expired or is not valid yet, so the signature cannot vouch for the sender.",
  revoked: "The sender's certificate has been revoked.",
  no_certificate: "The email does not include a readable certificate of the sender, so its signature cannot be checked.",
  unsupported: "The signature uses a method LegalWork cannot check.",
  failed: "LegalWork could not check this signature.",
  unavailable: "LegalWork checks S/MIME signatures only when it runs on Windows or Mac.",
};

async function checkLayer({ signedData, content }: SignedLayer, from: string | null, verify: Verify): Promise<SmimeSignature> {
  const certificate = signerCertificate(signedData);
  const signer = certificate ? certificate.emails.find(email => email === from) ?? certificate.emails[0] ?? certificate.name : null;
  let check = await verify(signedData, content).catch((): SignatureCheck => "failed");
  // macOS reports an expired certificate as untrusted.
  const now = Date.now();
  if (check === "untrusted" && ((certificate?.notAfter ?? now) < now || (certificate?.notBefore ?? now) > now)) check = "expired";
  if (check !== "good" && check !== "revocation_unknown") return { verified: false, signer, problem: PROBLEMS[check] };
  if (!certificate) return { verified: false, signer, problem: PROBLEMS.no_certificate };
  if (!certificate.signsEmail) return { verified: false, signer, problem: "The sender's certificate is not meant for signing email." };
  if (!from || !certificate.emails.includes(from)) {
    return { verified: false, signer, problem: `The signing certificate belongs to ${certificate.emails.join(", ") || certificate.name || "no email address"}, not to the sender${from ? ` ${from}` : ""}.` };
  }
  return { verified: true, signer, ...(check === "revocation_unknown" ? { note: "Windows could not check whether the sender's certificate was revoked." } : {}) };
}

/** Check each signature as email programs do: the signed text and attachments are unchanged, this computer
 * trusts the certificate, it may sign email, and it belongs to the sender. The first failure, or the
 * outermost signature's result. */
export async function checkSignature(content: SmimeContent, verify: Verify = verifySignedData): Promise<SmimeSignature | undefined> {
  // A signature LegalWork cannot locate, such as one on a part inside the email, is never reported as missing.
  if (content.signed && !content.signatures.length) return { verified: false, signer: null, problem: PROBLEMS.failed };
  let first: SmimeSignature | undefined;
  for (const layer of content.signatures) {
    const result = await checkLayer(layer, content.from, verify);
    if (!result.verified) return result;
    first ??= result;
  }
  return first;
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

/** Run a tool with `input` on stdin and `extra`, if given, on file descriptor 3, so content never touches the disk. */
function run(command: string, args: string[], input: Buffer, extra?: Buffer) {
  return new Promise<{ code: number | null; stdout: Buffer }>((resolve, reject) => {
    // macOS finds the login keychain through HOME, which LegalWork may point at its own folder.
    // Without HOME it uses the account's real home folder.
    const stdio: StdioOptions = extra ? ["pipe", "pipe", "ignore", "pipe"] : ["pipe", "pipe", "ignore"];
    const child = spawn(command, args, { stdio, env: { ...process.env, HOME: undefined } });
    const stdout: Buffer[] = [];
    let size = 0;
    // Leave time to allow keychain access or unlock a smart card.
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout?.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_SMIME_BYTES * 2) child.kill(); else stdout.push(chunk); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(stdout) }); });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    const third = child.stdio[3];
    if (extra && third && "end" in third) { third.on("error", () => {}); third.end(extra); }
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

// Signature check results of crypt32 (winerror.h) and the certificate chain's CERT_TRUST_* error bits (wincrypt.h).
const SIGNATURE_CHANGED = new Set([0x80090006 /* NTE_BAD_SIGNATURE */, 0x80091007 /* CRYPT_E_HASH_VALUE */, 0x8009200a /* CRYPT_E_UNEXPECTED_MSG_TYPE */]);
const TRUST_REVOKED = 0x4, TRUST_NOT_TIME_VALID = 0x1, TRUST_REVOCATION_UNKNOWN = 0x40 | 0x01000000; // and CERT_TRUST_IS_OFFLINE_REVOCATION

function windowsCheck({ error, trust }: { error: number; trust: number }): SignatureCheck {
  const code = error >>> 0;
  if (SIGNATURE_CHANGED.has(code) || code >>> 8 === 0x800931) return "changed";
  if (UNSUPPORTED.has(code)) return "unsupported";
  if (code === 0x80092004 /* CRYPT_E_NOT_FOUND */) return "no_certificate";
  if (code) { console.warn(`[connectors] S/MIME signature check failed (0x${code.toString(16)})`); return "failed"; }
  if (trust & TRUST_REVOKED) return "revoked";
  if (trust & TRUST_NOT_TIME_VALID) return "expired";
  if (trust & ~TRUST_REVOCATION_UNKNOWN) return "untrusted";
  return trust ? "revocation_unknown" : "good";
}

// `security cms -h 0` signer statuses (SecCmsVerificationStatus).
const MAC_CHECKS = new Map<string, SignatureCheck>([["GoodSignature", "good"], ["BadSignature", "changed"], ["DigestMismatch", "changed"], ["MalformedSignature", "changed"],
  ["SigningCertNotTrusted", "untrusted"], ["SigningCertNotFound", "no_certificate"], ["SignatureAlgorithmUnknown", "unsupported"], ["SignatureAlgorithmUnsupported", "unsupported"]]);

/** Ask the operating system whether a signature is intact and its certificate trusted on this computer. */
export async function verifySignedData(signedData: Buffer, content?: Buffer): Promise<SignatureCheck> {
  if (process.platform === "win32") {
    const smime = windowsSmime();
    return smime ? windowsCheck(await smime.verify(signedData, content)) : "unavailable";
  }
  if (process.platform === "darwin") {
    const result = await run("/usr/bin/security", ["cms", "-D", "-n", "-h", "0", ...(content ? ["-c", "/dev/fd/3"] : [])], signedData, content);
    return MAC_CHECKS.get(/\bsigner0\.status=(\w+)/.exec(result.stdout.toString("latin1"))?.[1] ?? "") ?? "failed";
  }
  return "unavailable";
}

function bytes(content: ArrayBuffer | Uint8Array | string) {
  if (typeof content === "string") throw invalid();
  return content instanceof ArrayBuffer ? Buffer.from(content) : Buffer.from(content);
}

/** A CMS structure from an S/MIME part. Some clients send it as base64 text inside the part. */
function cms(content: ArrayBuffer | Uint8Array | string) {
  const data = bytes(content);
  return data[0] === 0x30 ? data : Buffer.from(data.toString("latin1").replace(/-----[^-]*-----|\s/g, ""), "base64");
}

/** The two body parts of a clear-signed message: the signed part exactly as sent, with CRLF line ends
 * (RFC 8551 3.1.1), and the signature part. Null unless the body holds exactly these two parts.
 * Delimiters count only after the header block, and every line is looked at once. */
function splitClearSigned(mime: Buffer, contentType: string) {
  const boundary = /;\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType);
  if (!boundary) return null;
  const dash = `--${boundary[1] ?? boundary[2]}`;
  const lines = mime.toString("latin1").split("\n").map(line => line.endsWith("\r") ? line.slice(0, -1) : line);
  const body = lines.indexOf("") + 1;
  if (!body) return null;
  const parts: string[][] = [];
  let closed = false;
  for (const line of lines.slice(body)) {
    // A delimiter may be followed by spaces or tabs; the closing one ends with "--".
    const delimiter = line.startsWith(dash) ? /^(--)?[ \t]*$/.exec(line.slice(dash.length)) : null;
    if (delimiter?.[1]) { closed = true; break; }
    if (delimiter) parts.push([]);
    else parts[parts.length - 1]?.push(line);
  }
  if (!closed || parts.length !== 2) return null;
  return { content: Buffer.from(parts[0].join("\r\n"), "latin1"), signature: Buffer.from(parts[1].join("\r\n"), "latin1") };
}

/** Unwrap S/MIME layers (encrypted, opaque-signed, clear-signed, in any order) and return the readable
 * message. A clear-signed message is read from its signed part alone, so nothing outside the signed
 * bytes is ever shown as signed. A signed document such as Vertrag.pdf.p7m is an attachment, never a layer. */
export async function openSmime(mime: Buffer, decrypt: Decrypt = decryptEnvelopedData): Promise<SmimeContent> {
  if (mime.length > MAX_SMIME_BYTES) throw new ApiError(413, "smime_too_large", "This email is too large to open in LegalWork. Open it in Outlook.");
  const { default: PostalMime } = await import("postal-mime");
  // Email content is untrusted: a parser failure means a damaged email, never a server error.
  const parse = (data: Buffer) => PostalMime.parse(data, { attachmentEncoding: "arraybuffer", maxNestingDepth: 32, maxHeadersSize: 256 * 1024 }).catch(() => { throw invalid(); });
  let encrypted = false, signed = false, from: string | null = null;
  const signatures: SignedLayer[] = [];
  for (let layer = 0; layer < 5; layer++) {
    const email = await parse(mime);
    if (layer === 0 && email.from && "address" in email.from) from = email.from.address?.trim().toLowerCase() || null;
    const type = email.headers.find(header => header.key === "content-type")?.value ?? "";
    const parts = /^\s*multipart\/signed\b/i.test(type) ? splitClearSigned(mime, type) : null;
    const [signature] = parts ? (await parse(parts.signature)).attachments : [];
    if (parts && signature && PKCS7_SIGNATURE.test(signature.mimeType)) {
      signed = true;
      signatures.push({ signedData: cms(signature.content), content: parts.content });
      mime = parts.content;
      continue;
    }
    const [part] = email.attachments;
    if (!part || !(PKCS7_MIME.test(type) || (!email.text && !email.html && email.attachments.length === 1 && isSmimePart(null, part.filename)))) {
      // A clear-signed message whose parts cannot be told apart is shown without its signature
      // part, and with no signature, so it is reported as one that could not be checked.
      const clearSigned = CLEAR_SIGNED.test(type);
      const last = email.attachments[email.attachments.length - 1];
      const attachments = clearSigned && last && PKCS7_SIGNATURE.test(last.mimeType) ? email.attachments.slice(0, -1) : email.attachments;
      return { text: email.text ?? "", html: email.html ?? "", encrypted, signed: signed || clearSigned, from, signatures: clearSigned ? [] : signatures,
        attachments: attachments.map(item => ({ filename: item.filename ?? "attachment", mimeType: item.mimeType, content: bytes(item.content) })) };
    }
    const data = cms(part.content);
    const kind = cmsKind(data);
    if (kind === "auth-enveloped") throw new ApiError(422, "smime_unsupported", "This email uses AES-GCM S/MIME encryption, which LegalWork cannot decrypt yet. Open it in Outlook.");
    if (!kind) throw invalid();
    if (kind === "signed") { signed = true; signatures.push({ signedData: data }); } else encrypted = true;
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
