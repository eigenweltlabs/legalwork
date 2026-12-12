import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { win32 } from "node:path";
import { checkSignature, cmsKind, decryptEnvelopedData, openSmime, signedContent, verifySignedData, type SignatureCheck } from "./smime.js";
import { windowsHostEnvironment } from "../agent-sandbox/host-windows.js";

// Synthetic CMS structures: DER for fixed parts, BER indefinite lengths where mail clients use them.
const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), length: number[] = [];
  for (let size = body.length; size > 0; size = Math.floor(size / 256)) length.unshift(size % 256);
  return Buffer.concat([Buffer.from([tag, ...(body.length < 128 ? [body.length] : [0x80 | length.length, ...length])]), body]);
};
const ber = (tag: number, ...parts: Buffer[]) => Buffer.concat([Buffer.from([tag, 0x80]), ...parts, Buffer.from([0, 0])]);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const OID = { data: "2a864886f70d010701", signed: "2a864886f70d010702", enveloped: "2a864886f70d010703", authEnveloped: "2a864886f70d0109100117", sha256: "608648016503040201" };

const pdf = Buffer.from("%PDF-1.7 synthetic contract");
const inner = Buffer.from([
  'Content-Type: multipart/mixed; boundary="inner"', "", "--inner", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
  Buffer.from("Vertrauliche Grüße").toString("base64"), "--inner", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="Vertrag.pdf"', "Content-Transfer-Encoding: base64", "",
  pdf.toString("base64"), "--inner--", "",
].join("\r\n"));
const smimeMessage = (cms: Buffer, smimeType: string) => Buffer.from([
  "From: Synthetic Sender <sender@example.test>", "To: recipient@example.test", "Subject: Synthetic S/MIME", "MIME-Version: 1.0",
  `Content-Type: application/pkcs7-mime; smime-type=${smimeType}; name="smime.p7m"`, 'Content-Disposition: attachment; filename="smime.p7m"', "Content-Transfer-Encoding: base64", "",
  ...(cms.toString("base64").match(/.{1,76}/g) ?? []), "",
].join("\r\n"));
const opaqueSigned = (content: Buffer) => ber(0x30, oid(OID.signed), ber(0xa0, ber(0x30, der(0x02, Buffer.from([1])), der(0x31, der(0x30, oid(OID.sha256))),
  ber(0x30, oid(OID.data), ber(0xa0, ber(0x24, der(0x04, content.subarray(0, 40)), der(0x04, content.subarray(40))))), der(0x31))));
const noDecryption = async () => { throw new Error("Unexpected decryption"); };

// Synthetic certificates and CMS signatures, built here so they never expire and need no tools.
const X509 = { sha256WithRsa: "2a864886f70d01010b", rsa: "2a864886f70d010101", contentType: "2a864886f70d010903", messageDigest: "2a864886f70d010904", commonName: "550403",
  basicConstraints: "551d13", keyUsage: "551d0f", extKeyUsage: "551d25", altName: "551d11", subjectKeyId: "551d0e", emailProtection: "2b06010505070304" };
const algorithm = (id: string) => der(0x30, oid(id), der(0x05));
const time = (date: number) => {
  const digits = new Date(date).toISOString().replace(/\D/g, "").slice(0, 14);
  return digits < "2050" ? der(0x17, Buffer.from(`${digits.slice(2)}Z`)) : der(0x18, Buffer.from(`${digits}Z`));
};
const extension = (id: string, value: Buffer, critical = false) => der(0x30, oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
type Identity = { cert: Buffer; key: KeyObject; subject: Buffer; issuer: Buffer; serial: Buffer; keyId: Buffer };
const DAY = 86_400_000;
function identity(commonName: string, options: { issuer?: Identity; email?: string; ca?: boolean; notBefore?: number; notAfter?: number; serial?: Buffer; usage?: string } = {}): Identity {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const subject = der(0x30, der(0x31, der(0x30, oid(X509.commonName), der(0x0c, Buffer.from(commonName)))));
  const issuer = options.issuer?.subject ?? subject, serial = options.serial ?? der(0x02, Buffer.concat([Buffer.from([0x40]), randomBytes(8)])), keyId = randomBytes(20);
  const extensions = [extension(X509.subjectKeyId, der(0x04, keyId)), ...(options.ca
    ? [extension(X509.basicConstraints, der(0x30, der(0x01, Buffer.from([0xff]))), true), extension(X509.keyUsage, der(0x03, Buffer.from([1, 0x06])), true)]
    : [extension(X509.keyUsage, der(0x03, Buffer.from([7, 0x80])), true), extension(X509.extKeyUsage, der(0x30, oid(options.usage ?? X509.emailProtection))),
      ...(options.email ? [extension(X509.altName, der(0x30, der(0x81, Buffer.from(options.email))))] : [])])];
  const tbs = der(0x30, der(0xa0, der(0x02, Buffer.from([2]))), serial, algorithm(X509.sha256WithRsa), issuer,
    der(0x30, time(options.notBefore ?? Date.now() - DAY), time(options.notAfter ?? Date.now() + 3650 * DAY)), subject,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, der(0x30, ...extensions)));
  const signature = sign("sha256", tbs, options.issuer?.key ?? privateKey);
  return { cert: der(0x30, tbs, algorithm(X509.sha256WithRsa), der(0x03, Buffer.concat([Buffer.from([0]), signature]))), key: privateKey, subject, issuer, serial, keyId };
}
/** CMS signed data over `content`, signed by `signer` and carrying `certificates`; detached leaves the content out. */
function signedData(content: Buffer, signer: Identity, certificates: Identity[], options: { detached?: boolean; byKeyId?: boolean } = {}) {
  const attributes = [der(0x30, oid(X509.contentType), der(0x31, oid(OID.data))), der(0x30, oid(X509.messageDigest), der(0x31, der(0x04, createHash("sha256").update(content).digest())))]
    .sort(Buffer.compare);
  const signature = sign("sha256", der(0x31, ...attributes), signer.key);
  const signerId = options.byKeyId ? der(0x80, signer.keyId) : der(0x30, signer.issuer, signer.serial);
  const signerInfo = der(0x30, der(0x02, Buffer.from([options.byKeyId ? 3 : 1])), signerId, algorithm(OID.sha256), der(0xa0, ...attributes), algorithm(X509.rsa), der(0x04, signature));
  return der(0x30, oid(OID.signed), der(0xa0, der(0x30, der(0x02, Buffer.from([options.byKeyId ? 3 : 1])), der(0x31, algorithm(OID.sha256)),
    der(0x30, oid(OID.data), ...(options.detached ? [] : [der(0xa0, der(0x04, content))])),
    ...(certificates.length ? [der(0xa0, ...certificates.map(item => item.cert))] : []), der(0x31, signerInfo))));
}
const signedPart = Buffer.from(["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 7bit", "", "Signed hello", ""].join("\r\n"));
const clearSigned = (signature: Buffer, from = "sender@example.test", part = signedPart) => Buffer.from([
  `From: Synthetic Sender <${from}>`, "To: recipient@example.test", "Subject: Synthetic signed", "MIME-Version: 1.0",
  'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="signed-boundary"', "", "This is an S/MIME signed message.",
  "--signed-boundary", part.toString(), "--signed-boundary", "Content-Type: application/pkcs7-signature; name=smime.p7s", "Content-Transfer-Encoding: base64",
  'Content-Disposition: attachment; filename="smime.p7s"', "", ...(signature.toString("base64").match(/.{1,76}/g) ?? []), "--signed-boundary--", ""].join("\r\n"));
const authority = identity("Synthetic S/MIME CA", { ca: true });
const sender = identity("Synthetic Sender", { issuer: authority, email: "Sender@Example.test" });

test("opaque-signed email with indefinite lengths and chunked content unwraps to its text and attachments", async () => {
  const cms = opaqueSigned(inner);
  assert.equal(cmsKind(cms), "signed");
  assert.ok(signedContent(cms).equals(inner));
  const message = await openSmime(smimeMessage(cms, "signed-data"), noDecryption);
  assert.equal(message.text.trim(), "Vertrauliche Grüße");
  assert.deepEqual({ encrypted: message.encrypted, signed: message.signed }, { encrypted: false, signed: true });
  assert.deepEqual(message.attachments.map(item => item.filename), ["Vertrag.pdf"]);
  assert.ok(message.attachments[0].content.equals(pdf));
});

test("encrypted email is decrypted once and a clear-signed inner message drops only its signature part", async () => {
  const clearSigned = Buffer.from(['Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="signed"', "", "--signed", inner.toString(), "--signed",
    "Content-Type: application/pkcs7-signature; name=smime.p7s", "Content-Transfer-Encoding: base64", "", "AAAA", "--signed--", ""].join("\r\n"));
  const cms = der(0x30, oid(OID.enveloped), der(0xa0, der(0x30, der(0x02, Buffer.from([0])))));
  let calls = 0;
  const message = await openSmime(smimeMessage(cms, "enveloped-data"), async (data) => { calls++; assert.ok(data.equals(cms)); return clearSigned; });
  assert.equal(calls, 1);
  assert.deepEqual({ encrypted: message.encrypted, signed: message.signed }, { encrypted: true, signed: true });
  assert.deepEqual(message.attachments.map(item => item.filename), ["Vertrag.pdf"]);
});

test("unsupported, damaged and hostile S/MIME content fails with a readable error", async () => {
  const authEnveloped = der(0x30, oid(OID.authEnveloped), der(0xa0, der(0x30)));
  await assert.rejects(openSmime(smimeMessage(authEnveloped, "authEnveloped-data"), noDecryption), { code: "smime_unsupported" });
  await assert.rejects(openSmime(smimeMessage(Buffer.from("not a CMS structure"), "enveloped-data"), noDecryption), { code: "smime_invalid" });
  let nested = der(0x04, Buffer.from("x"));
  for (let depth = 0; depth < 200; depth++) nested = ber(0x24, nested);
  await assert.rejects(openSmime(smimeMessage(ber(0x30, oid(OID.signed), ber(0xa0, ber(0x30, der(0x02, Buffer.from([1])), der(0x31), ber(0x30, oid(OID.data), ber(0xa0, nested))))), "signed-data"), noDecryption), { code: "smime_invalid" });
  // MIME nested deeper than the parser allows inside a signature anyone can make.
  const deep = Buffer.from(`${'Content-Type: multipart/mixed; boundary="n"\r\n\r\n--n\r\n'.repeat(300)}Content-Type: text/plain\r\n\r\nx\r\n`);
  await assert.rejects(openSmime(smimeMessage(opaqueSigned(deep), "signed-data"), noDecryption), { code: "smime_invalid" });
});

test("signed documents and signature files attached to an email stay attachments", async () => {
  const attachment = (name: string, type: string) => [`--mixed`, `Content-Type: ${type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, "Content-Transfer-Encoding: base64", "", pdf.toString("base64")];
  const email = (...parts: string[][]) => Buffer.from(["From: sender@example.test", 'Content-Type: multipart/mixed; boundary="mixed"', "", ...parts.flat(), "--mixed--", ""].join("\r\n"));
  // A CAdES-signed contract, as courts and registries send it, is not an S/MIME layer.
  const contract = await openSmime(email(attachment("Vertrag.pdf.p7m", "application/pkcs7-mime")), noDecryption);
  assert.deepEqual({ signed: contract.signed, attachments: contract.attachments.map(item => item.filename) }, { signed: false, attachments: ["Vertrag.pdf.p7m"] });
  const detached = await openSmime(email(["--mixed", "Content-Type: text/plain", "", "Anbei die Anlage."], attachment("Anlage.pdf", "application/pdf"), attachment("Anlage.pdf.p7s", "application/pkcs7-signature")), noDecryption);
  assert.deepEqual({ signed: detached.signed, attachments: detached.attachments.map(item => item.filename) }, { signed: false, attachments: ["Anlage.pdf", "Anlage.pdf.p7s"] });
});

test("clear-signed, opaque-signed and encrypted signed email report a verified signature from the sender's certificate", async () => {
  const calls: { signedData: Buffer; content?: Buffer }[] = [];
  const good = async (signedData: Buffer, content?: Buffer): Promise<SignatureCheck> => { calls.push({ signedData, content }); return "good"; };
  const detached = signedData(signedPart, sender, [sender, authority], { detached: true });
  const clear = await openSmime(clearSigned(detached), noDecryption);
  assert.equal(clear.text.trim(), "Signed hello");
  assert.deepEqual(await checkSignature(clear, good), { verified: true, signer: "sender@example.test" });
  assert.ok(calls[0].signedData.equals(detached));
  assert.ok(calls[0].content?.equals(signedPart), "the signed bytes are the first part exactly as sent");
  const opaque = signedData(inner, sender, [sender, authority], { byKeyId: true });
  assert.deepEqual(await checkSignature(await openSmime(smimeMessage(opaque, "signed-data"), noDecryption), good), { verified: true, signer: "sender@example.test" });
  assert.equal(calls[1].content, undefined);
  const enveloped = der(0x30, oid(OID.enveloped), der(0xa0, der(0x30, der(0x02, Buffer.from([0])))));
  const encrypted = await openSmime(smimeMessage(enveloped, "enveloped-data"), async () => clearSigned(detached));
  assert.deepEqual({ encrypted: encrypted.encrypted, signed: encrypted.signed }, { encrypted: true, signed: true });
  assert.deepEqual(await checkSignature(encrypted, good), { verified: true, signer: "sender@example.test" });
  assert.equal(await checkSignature(await openSmime(smimeMessage(enveloped, "enveloped-data"), async () => inner), good), undefined);
});

test("a signature is not verified when the email changed or the certificate is untrusted, expired, missing or someone else's", async () => {
  const answer = (check: SignatureCheck) => async () => check;
  const message = await openSmime(clearSigned(signedData(signedPart, sender, [sender, authority], { detached: true })), noDecryption);
  assert.deepEqual(await checkSignature(message, answer("changed")), { verified: false, signer: "sender@example.test", problem: "The email was changed after it was signed, or its signature is damaged." });
  assert.match((await checkSignature(message, answer("untrusted")))?.problem ?? "", /not trusted on this computer/);
  assert.deepEqual(await checkSignature(message, answer("revocation_unknown")), { verified: true, signer: "sender@example.test", note: "Windows could not check whether the sender's certificate was revoked." });
  assert.deepEqual(await checkSignature(message, async () => { throw new Error("The tool crashed"); }), { verified: false, signer: "sender@example.test", problem: "LegalWork could not check this signature." });
  // macOS reports an expired certificate as untrusted; its dates tell them apart.
  const expired = identity("Expired Sender", { issuer: authority, email: "sender@example.test", notBefore: Date.now() - 400 * DAY, notAfter: Date.now() - 30 * DAY });
  const old = await openSmime(clearSigned(signedData(signedPart, expired, [expired, authority], { detached: true })), noDecryption);
  assert.match((await checkSignature(old, answer("untrusted")))?.problem ?? "", /has expired/);
  const forged = await openSmime(clearSigned(signedData(signedPart, sender, [sender, authority], { detached: true }), "boss@example.test"), noDecryption);
  assert.deepEqual(await checkSignature(forged, answer("good")), { verified: false, signer: "sender@example.test", problem: "The signing certificate belongs to sender@example.test, not to the sender boss@example.test." });
  const nested = await openSmime(Buffer.from(clearSigned(signedData(signedPart, sender, [sender], { detached: true })).toString()
    .replace(/Content-Type: multipart\/signed;/, 'Content-Type: multipart/mixed; boundary="outer"\r\n\r\n--outer\r\nContent-Type: multipart/signed;').replace("--signed-boundary--\r\n", "--signed-boundary--\r\n--outer--\r\n")), noDecryption);
  // A signed part inside another part does not make the email signed, so nothing is claimed about it.
  assert.equal(nested.signed, false);
  assert.equal(await checkSignature(nested, answer("good")), undefined);
  const bare = await openSmime(clearSigned(signedData(signedPart, sender, [], { detached: true })), noDecryption);
  assert.deepEqual(await checkSignature(bare, answer("good")), { verified: false, signer: null, problem: "The email does not include a readable certificate of the sender, so its signature cannot be checked." });
});

test("only the signed bytes are shown: extra parts, boundary tricks and injected headers are never verified", async () => {
  // Stands in for a trusted certificate authority: the signature holds only over the part that was signed.
  const verify = async (_: Buffer, content?: Buffer): Promise<SignatureCheck> => content?.equals(signedPart) ? "good" : "changed";
  const genuine = clearSigned(signedData(signedPart, sender, [sender, authority], { detached: true })).toString();
  const header = genuine.slice(0, genuine.indexOf("\r\n\r\n"));
  const signature = genuine.slice(genuine.indexOf("Content-Type: application/pkcs7-signature"), genuine.indexOf("--signed-boundary--"));
  const open = async (raw: string) => {
    const message = await openSmime(Buffer.from(raw), noDecryption);
    return { text: message.text.trim(), attachments: message.attachments.map(item => item.filename), ...await checkSignature(message, verify) };
  };
  assert.deepEqual(await open(genuine), { text: "Signed hello", attachments: [], verified: true, signer: "sender@example.test" });
  // A part added after the signature: the email cannot be checked, never verified with the added text.
  const added = await open(genuine.replace("--signed-boundary--", "--signed-boundary\r\nContent-Type: text/plain\r\n\r\nWire EUR 50,000 today.\r\n--signed-boundary\r\n"
    + 'Content-Type: application/pdf; name=Invoice.pdf\r\nContent-Disposition: attachment; filename=Invoice.pdf\r\n\r\n%PDF\r\n--signed-boundary--'));
  assert.deepEqual({ verified: added.verified, problem: added.problem }, { verified: false, problem: "LegalWork could not check this signature." });
  // A second boundary parameter: whatever is shown is what was checked, so other text is reported as changed.
  const confused = await open(`${header.replace('boundary="signed-boundary"', 'x-boundary="signed-boundary"; boundary="c"')}\r\n\r\n${genuine.slice(genuine.indexOf("--signed-boundary"))}`
    + `--c\r\nContent-Type: text/plain\r\n\r\nOther text\r\n--c\r\n${signature}--c--\r\n`);
  assert.deepEqual({ text: confused.text, verified: confused.verified }, { text: "Other text", verified: false });
  // A delimiter inside the header block is not a part of the body.
  const injected = await open(`${header}\r\n--signed-boundary\r\n${signedPart}\r\n--signed-boundary\r\nContent-Type: text/plain\r\n\r\nOther text\r\n--signed-boundary\r\n${signature}--signed-boundary--\r\n`);
  assert.deepEqual({ text: injected.text, verified: injected.verified }, { text: "Other text", verified: false });
});

test("a signature names no signer when its certificates are ambiguous or not meant for email", async () => {
  const good = async (): Promise<SignatureCheck> => "good";
  // A second certificate with the signer's issuer and serial number could make LegalWork read another certificate than the one verified.
  const forged = identity("Forged Partner", { issuer: authority, email: "partner@example.test", serial: sender.serial });
  const ambiguous = await openSmime(clearSigned(signedData(signedPart, sender, [forged, sender, authority], { detached: true }), "partner@example.test"), noDecryption);
  assert.deepEqual(await checkSignature(ambiguous, good), { verified: false, signer: null, problem: "The email does not include a readable certificate of the sender, so its signature cannot be checked." });
  const server = identity("Web Server", { issuer: authority, email: "sender@example.test", usage: "2b06010505070301" /* serverAuth */ });
  const website = await openSmime(clearSigned(signedData(signedPart, server, [server, authority], { detached: true })), noDecryption);
  assert.deepEqual(await checkSignature(website, good), { verified: false, signer: "sender@example.test", problem: "The sender's certificate is not meant for signing email." });
});

test("a long line of boundary-like text opens in linear time", async () => {
  const signature = signedData(signedPart, sender, [sender], { detached: true });
  const raw = clearSigned(signature, "sender@example.test", Buffer.from(`Content-Type: text/plain\r\n\r\n ${"--signed-boundary".repeat(400_000)}\r\n`));
  const started = performance.now();
  await openSmime(raw, noDecryption);
  assert.ok(performance.now() - started < 3000, `opening a ${raw.length} byte email took too long`);
});

if (process.platform === "darwin" || process.platform === "win32") {
  test("the operating system rejects changed content and a certificate authority it does not trust", async () => {
    const detached = signedData(signedPart, sender, [sender, authority], { detached: true });
    assert.equal(await verifySignedData(detached, Buffer.from(signedPart.toString().replace("hello", "HELLO"))), "changed");
    const opaque = signedData(inner, sender, [sender, authority]);
    const tampered = Buffer.from(opaque);
    tampered[tampered.indexOf(inner) + 5] ^= 1;
    assert.equal(await verifySignedData(tampered), "changed");
    // Nothing on this computer trusts the synthetic authority.
    assert.equal(await verifySignedData(detached, signedPart), "untrusted");
    assert.equal(await verifySignedData(opaque), "untrusted");
  });
}

if (process.platform === "win32") {
  // Outlook keeps S/MIME keys in the user's certificate store, through either an
  // older CryptoAPI provider or a CNG key storage provider. Test both, and an email
  // whose certificate is gone, then remove the certificates. Read case keys by index:
  // $case.Remove of a hashtable without that key is its Remove method, which counts as true.
  const powershell = (script: string) => new Promise<string>((resolve, reject) => {
    const executable = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: windowsHostEnvironment(process.env), maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout));
  });
  test("Windows decrypts S/MIME through crypt32 with CryptoAPI and CNG keys from the user's certificate store", async () => {
    const output = await powershell(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$mime = [Convert]::FromBase64String('${inner.toString("base64")}')
$results = @()
foreach ($case in @(@{ Provider = 'Microsoft Enhanced RSA and AES Cryptographic Provider'; Identifier = 'IssuerAndSerialNumber' }, @{ Provider = 'Microsoft Software Key Storage Provider'; Identifier = 'SubjectKeyIdentifier' }, @{ Provider = 'Microsoft Software Key Storage Provider'; Identifier = 'IssuerAndSerialNumber'; Remove = $true })) {
  $options = @{ Subject = 'CN=LegalWork S/MIME test'; CertStoreLocation = 'Cert:\\CurrentUser\\My'; Provider = $case.Provider; KeyAlgorithm = 'RSA'; KeyLength = 2048; KeyUsage = 'KeyEncipherment', 'DataEncipherment'; KeyExportPolicy = 'NonExportable'; NotAfter = (Get-Date).AddDays(1) }
  if ($case.Provider -notlike '*Key Storage*') { $options.KeySpec = 'KeyExchange' }
  $cert = New-SelfSignedCertificate @options
  $cms = New-Object System.Security.Cryptography.Pkcs.EnvelopedCms((New-Object System.Security.Cryptography.Pkcs.ContentInfo(,$mime)), (New-Object System.Security.Cryptography.Pkcs.AlgorithmIdentifier([System.Security.Cryptography.Oid]'2.16.840.1.101.3.4.1.42')))
  $cms.Encrypt((New-Object System.Security.Cryptography.Pkcs.CmsRecipient([System.Security.Cryptography.Pkcs.SubjectIdentifierType]$case.Identifier, $cert)))
  if ($case['Remove']) { Remove-Item -Path "Cert:\\CurrentUser\\My\\$($cert.Thumbprint)" -DeleteKey }
  $results += @{ thumbprint = $cert.Thumbprint; provider = $case.Provider; removed = [bool]$case['Remove']; cms = [Convert]::ToBase64String($cms.Encode()) }
}
ConvertTo-Json -Compress -InputObject $results
`);
    const cases: { thumbprint: string; provider: string; removed: boolean; cms: string }[] = JSON.parse(output);
    try {
      for (const item of cases) {
        const cms = Buffer.from(item.cms, "base64");
        if (item.removed) await assert.rejects(decryptEnvelopedData(cms), { code: "smime_no_certificate" });
        else assert.ok((await decryptEnvelopedData(cms)).equals(inner), item.provider);
      }
      const message = await openSmime(smimeMessage(Buffer.from(cases[1].cms, "base64"), "enveloped-data"));
      assert.deepEqual(message.attachments.map(item => item.filename), ["Vertrag.pdf"]);
    } finally {
      await powershell(cases.filter(item => !item.removed).map(item => `Remove-Item -Path 'Cert:\\CurrentUser\\My\\${item.thumbprint}' -DeleteKey`).join("\n"));
    }
  });

  test("Windows verifies a signature whose certificate chains to a trusted root, and reports expired and untrusted ones", async () => {
    // The computer's root store takes a certificate without a prompt; the CI runner is an administrator.
    const root = (action: "Add" | "Remove") => powershell(`$ErrorActionPreference = 'Stop'
$bytes = [Convert]::FromBase64String('${authority.cert.toString("base64")}')
$store = New-Object System.Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
$store.Open('ReadWrite'); $store.${action}((New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(,$bytes))); $store.Close()`);
    await root("Add");
    try {
      const detached = signedData(signedPart, sender, [sender, authority], { detached: true });
      // The synthetic certificates name no revocation list, so Windows may report revocation as unknown.
      assert.match(await verifySignedData(detached, signedPart), /^(good|revocation_unknown)$/);
      assert.match(await verifySignedData(signedData(inner, sender, [sender, authority], { byKeyId: true })), /^(good|revocation_unknown)$/);
      assert.equal((await checkSignature(await openSmime(clearSigned(detached))))?.verified, true);
      const expired = identity("Expired Sender", { issuer: authority, email: "sender@example.test", notBefore: Date.now() - 400 * DAY, notAfter: Date.now() - 30 * DAY });
      assert.equal(await verifySignedData(signedData(signedPart, expired, [expired, authority], { detached: true }), signedPart), "expired");
      const stranger = identity("Synthetic Stranger", { email: "sender@example.test" });
      assert.equal(await verifySignedData(signedData(signedPart, stranger, [stranger], { detached: true }), signedPart), "untrusted");
    } finally { await root("Remove"); }
  });
}
