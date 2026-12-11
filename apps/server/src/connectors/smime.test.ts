import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { cmsKind, decryptEnvelopedData, openSmime, signedContent } from "./smime.js";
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

if (process.platform === "win32") {
  // Outlook keeps S/MIME keys in the user's certificate store, through either an
  // older CryptoAPI provider or a CNG key storage provider. Test both, and an email
  // whose certificate is gone, then remove the certificates.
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
  if ($case.Remove) { Remove-Item -Path "Cert:\\CurrentUser\\My\\$($cert.Thumbprint)" -DeleteKey }
  $results += @{ thumbprint = $cert.Thumbprint; provider = $case.Provider; removed = [bool]$case.Remove; cms = [Convert]::ToBase64String($cms.Encode()) }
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
}
