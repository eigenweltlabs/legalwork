import { spawn } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { win32 } from "node:path";
import { ApiError } from "../errors.js";
import { windowsHostEnvironment } from "../agent-sandbox/host-windows.js";

export type SmimeContent = {
  text: string; html: string; encrypted: boolean; signed: boolean;
  attachments: { filename: string; mimeType: string; content: Buffer }[];
};
type Decrypt = (envelopedData: Buffer) => Promise<Buffer>;
/** A recipient whose RSA key wraps the content key. Certificates are matched by issuer and serial or by key identifier. */
export type KeyTransport = { issuer: string | null; serial: string | null; ski: string | null; padding: string; key: string };

const MAX_SMIME_BYTES = 64 * 1024 * 1024;
const PKCS7_MIME = /^\s*application\/(?:x-)?pkcs7-mime\b/i;
const PKCS7_SIGNATURE = /^\s*application\/(?:x-)?pkcs7-signature\b/i;
const CMS_TYPES: Record<string, "enveloped" | "signed" | "auth-enveloped"> = {
  "2a864886f70d010703": "enveloped", // 1.2.840.113549.1.7.3
  "2a864886f70d010702": "signed", // 1.2.840.113549.1.7.2
  "2a864886f70d0109100117": "auth-enveloped", // 1.2.840.113549.1.9.16.1.23
};

// Content and key-encryption algorithms for unwrapping the content key outside EnvelopedCms.
const CIPHERS: Record<string, string> = {
  "608648016503040102": "aes-128-cbc", "608648016503040116": "aes-192-cbc", "60864801650304012a": "aes-256-cbc", "2a864886f70d0307": "des-ede3-cbc",
};
const OAEP_HASHES: Record<string, string> = { "2b0e03021a": "oaep-sha1", "608648016503040201": "oaep-sha256", "608648016503040202": "oaep-sha384", "608648016503040203": "oaep-sha512" };
const RSA_ENCRYPTION = "2a864886f70d010101", RSAES_OAEP = "2a864886f70d010107";

const invalid = () => new ApiError(422, "smime_invalid", "This email's S/MIME content is damaged or uses a format LegalWork cannot read. Open it in Outlook.");

/** Whether a part is an S/MIME envelope (encrypted or opaque-signed) rather than readable content. */
export function isSmimePart(mimeType: string | null | undefined, filename?: string | null) {
  return PKCS7_MIME.test(mimeType ?? "") || /^smime\.p7m$/i.test(filename ?? "");
}

// A minimal BER reader for the CMS structures S/MIME uses, including the
// indefinite lengths and chunked OCTET STRINGs that mail clients produce.
type Node = { id: number; start: number; body: number; end: number; next: number };
function read(data: Buffer, offset: number, limit: number, depth = 0): Node {
  if (depth > 32 || offset + 2 > limit || (data[offset] & 0x1f) === 0x1f) throw invalid();
  const id = data[offset];
  let position = offset + 2;
  let length = data[offset + 1];
  if (length === 0x80) {
    if (!(id & 0x20)) throw invalid();
    for (let cursor = position; ; cursor = read(data, cursor, limit, depth + 1).next) {
      if (cursor + 2 > limit) throw invalid();
      if (data[cursor] === 0 && data[cursor + 1] === 0) return { id, start: offset, body: position, end: cursor, next: cursor + 2 };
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
  return { id, start: offset, body: position, end: position + length, next: position + length };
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

const hex = (data: Buffer, node: Node | undefined) => node ? data.subarray(node.body, node.end).toString("hex") : "";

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

/** The recipients, content algorithm and ciphertext of enveloped data. Only key-transport (RSA) recipients are listed. */
export function envelopedData(data: Buffer) {
  const [, wrapper] = children(data, read(data, 0, data.length));
  const [enveloped] = wrapper?.id === 0xa0 ? children(data, wrapper) : [];
  const parts = enveloped?.id === 0x30 ? children(data, enveloped) : [];
  const recipientSet = parts.find(node => node.id === 0x31), content = parts.find(node => node.id === 0x30);
  if (!recipientSet || !content) throw invalid();
  const recipients: KeyTransport[] = children(data, recipientSet).filter(node => node.id === 0x30).flatMap(recipient => {
    const [, id, algorithm, key] = children(data, recipient);
    const [oid, parameters] = algorithm?.id === 0x30 ? children(data, algorithm) : [];
    const hash = parameters?.id === 0x30 ? children(data, parameters).find(node => node.id === 0xa0) : undefined;
    const [hashAlgorithm] = hash ? children(data, hash) : [];
    const padding = hex(data, oid) === RSA_ENCRYPTION ? "pkcs1" : hex(data, oid) === RSAES_OAEP ? OAEP_HASHES[hashAlgorithm ? hex(data, children(data, hashAlgorithm)[0]) : "2b0e03021a"] : undefined;
    if (!padding || key?.id !== 0x04 || (id?.id !== 0x30 && id?.id !== 0x80)) return [];
    const [issuer, serial] = id.id === 0x30 ? children(data, id) : [];
    if (id.id === 0x30 && (issuer?.id !== 0x30 || serial?.id !== 0x02)) return [];
    return [{ issuer: issuer ? data.subarray(issuer.start, issuer.next).toString("base64") : null, serial: serial ? hex(data, serial).replace(/^(?:00)+(?=.)/, "").toUpperCase() : null,
      ski: id.id === 0x80 ? hex(data, id).toUpperCase() : null, padding, key: data.subarray(key.body, key.end).toString("base64") }];
  });
  const [, algorithm, encrypted] = children(data, content);
  const [oid, iv] = algorithm?.id === 0x30 ? children(data, algorithm) : [];
  const cipher = CIPHERS[hex(data, oid)];
  if (!cipher || iv?.id !== 0x04) throw new ApiError(422, "smime_unsupported", "This email uses an S/MIME encryption method LegalWork cannot decrypt. Open it in Outlook.");
  if (encrypted?.id !== 0x80 && encrypted?.id !== 0xa0) throw invalid();
  const ciphertext = encrypted.id === 0x80 ? data.subarray(encrypted.body, encrypted.end) : Buffer.concat(children(data, encrypted).map(child => octets(data, child)));
  return { recipients, cipher, iv: data.subarray(iv.body, iv.end), ciphertext };
}

const noCertificate = () => new ApiError(422, "smime_no_certificate", "No certificate on this computer can decrypt this email. Install the S/MIME certificate Outlook uses, including its private key, for your Windows user, then try again.");

/** Decrypt enveloped data after `unwrap` has decrypted the content key with a recipient's private key. */
export async function decryptWithKeyTransport(data: Buffer, unwrap: (recipients: KeyTransport[]) => Promise<Buffer>) {
  const { recipients, cipher, iv, ciphertext } = envelopedData(data);
  if (!recipients.length) throw noCertificate();
  const key = await unwrap(recipients);
  try {
    const decipher = createDecipheriv(cipher, key, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch { throw noCertificate(); }
}

// Windows PowerShell's .NET Framework searches the current user's and the
// computer's personal certificate stores, where Outlook keeps S/MIME keys.
// https://learn.microsoft.com/dotnet/api/system.security.cryptography.pkcs.envelopedcms.decrypt
const WINDOWS_DECRYPT_SCRIPT = `
$ErrorActionPreference = 'Stop'
try { Add-Type -AssemblyName System.Security; $cms = New-Object System.Security.Cryptography.Pkcs.EnvelopedCms }
catch { [Console]::Error.WriteLine('LEGALWORK_SMIME_UNAVAILABLE'); exit 4 }
try { $cms.Decode([Convert]::FromBase64String([Console]::In.ReadToEnd())) }
catch { [Console]::Error.WriteLine('LEGALWORK_SMIME_INVALID'); exit 2 }
try { $cms.Decrypt() }
catch { [Console]::Error.WriteLine('LEGALWORK_SMIME_NO_KEY ' + $_.Exception.HResult); exit 3 }
[Console]::Out.Write([Convert]::ToBase64String($cms.ContentInfo.Content))
`;

// EnvelopedCms on .NET Framework may not open keys kept by a CNG key storage
// provider. GetRSAPrivateKey opens both CNG and older CryptoAPI keys, so this
// script only unwraps the content key; LegalWork decrypts the content itself.
const WINDOWS_KEY_SCRIPT = `
$ErrorActionPreference = 'Stop'
$recipients = [Console]::In.ReadToEnd() | ConvertFrom-Json
$paddings = @{ 'pkcs1' = [System.Security.Cryptography.RSAEncryptionPadding]::Pkcs1; 'oaep-sha1' = [System.Security.Cryptography.RSAEncryptionPadding]::OaepSHA1; 'oaep-sha256' = [System.Security.Cryptography.RSAEncryptionPadding]::OaepSHA256; 'oaep-sha384' = [System.Security.Cryptography.RSAEncryptionPadding]::OaepSHA384; 'oaep-sha512' = [System.Security.Cryptography.RSAEncryptionPadding]::OaepSHA512 }
$failure = 'none'
foreach ($location in 'CurrentUser', 'LocalMachine') {
  $store = New-Object System.Security.Cryptography.X509Certificates.X509Store('My', $location)
  try { $store.Open('ReadOnly, OpenExistingOnly') } catch { continue }
  foreach ($cert in $store.Certificates) {
    if (-not $cert.HasPrivateKey) { continue }
    $ski = $cert.Extensions['2.5.29.14']
    foreach ($recipient in $recipients) {
      $isRecipient = if ($recipient.ski) { $ski -and $ski.SubjectKeyIdentifier -eq $recipient.ski } else { [Convert]::ToBase64String($cert.IssuerName.RawData) -eq $recipient.issuer -and $cert.SerialNumber.TrimStart('0') -eq $recipient.serial.TrimStart('0') }
      if (-not $isRecipient) { continue }
      try {
        $rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
        [Console]::Out.Write([Convert]::ToBase64String($rsa.Decrypt([Convert]::FromBase64String($recipient.key), $paddings[$recipient.padding])))
        exit 0
      } catch { $failure = $_.Exception.HResult }
    }
  }
}
[Console]::Error.WriteLine('LEGALWORK_SMIME_NO_KEY ' + $failure); exit 3
`;

async function powershell(script: string, input: string) {
  const executable = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return run(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], input, windowsHostEnvironment(process.env)).catch(() => undefined);
}
const base64Output = (output: Buffer) => Buffer.from(output.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
const decryptionFailure = (step: string, stderr: string) => console.warn(`[connectors] S/MIME ${step} failed (${/LEGALWORK_SMIME_NO_KEY (\S+)/.exec(stderr)?.[1] ?? "unknown"})`);

function run(command: string, args: string[], input: string | Buffer, env?: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: Buffer; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    let size = 0, stderr = "";
    // Leave time to unlock a smart card or allow keychain access.
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_SMIME_BYTES * 2) child.kill(); else stdout.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString(); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(stdout), stderr }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** Decrypt the content key with the private key of a matching certificate in the Windows certificate store. */
export async function unwrapWithWindowsCertificate(recipients: KeyTransport[]) {
  const result = await powershell(WINDOWS_KEY_SCRIPT, JSON.stringify(recipients));
  if (result?.code === 0) return base64Output(result.stdout);
  decryptionFailure("certificate key decryption", result?.stderr ?? "");
  throw noCertificate();
}

/** Decrypt with the user's own certificate on this computer. The private key never leaves its store. */
export async function decryptEnvelopedData(data: Buffer): Promise<Buffer> {
  if (process.platform === "win32") {
    const result = await powershell(WINDOWS_DECRYPT_SCRIPT, data.toString("base64"));
    if (result?.code === 0) return base64Output(result.stdout);
    if (result?.stderr.includes("LEGALWORK_SMIME_INVALID")) throw invalid();
    if (!result?.stderr.includes("LEGALWORK_SMIME_NO_KEY")) throw new ApiError(422, "smime_unavailable", "Windows could not start S/MIME decryption on this computer. Open the email in Outlook.");
    decryptionFailure("EnvelopedCms decryption", result.stderr);
    return decryptWithKeyTransport(data, unwrapWithWindowsCertificate);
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
 * Clear-signed messages are already readable; their signature part is omitted. */
export async function openSmime(mime: Buffer, decrypt: Decrypt = decryptEnvelopedData): Promise<SmimeContent> {
  if (mime.length > MAX_SMIME_BYTES) throw new ApiError(413, "smime_too_large", "This email is too large to open in LegalWork. Open it in Outlook.");
  const { default: PostalMime } = await import("postal-mime");
  let encrypted = false, signed = false;
  for (let layer = 0; layer < 5; layer++) {
    const email = await PostalMime.parse(mime, { attachmentEncoding: "arraybuffer" });
    const type = email.headers.find(header => header.key === "content-type")?.value ?? "";
    const [part] = email.attachments;
    if (!part || !(PKCS7_MIME.test(type) || (!email.text && !email.html && email.attachments.length === 1 && isSmimePart(part.mimeType, part.filename)))) {
      const attachments = email.attachments.filter(item => !PKCS7_SIGNATURE.test(item.mimeType));
      return { text: email.text ?? "", html: email.html ?? "", encrypted, signed: signed || attachments.length < email.attachments.length,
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
