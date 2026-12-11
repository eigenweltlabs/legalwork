import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { constants, createCipheriv, generateKeyPairSync, privateDecrypt, publicEncrypt } from "node:crypto";
import { win32 } from "node:path";
import { cmsKind, decryptEnvelopedData, decryptWithKeyTransport, openSmime, signedContent, unwrapWithWindowsCertificate, type KeyTransport } from "./smime.js";
import { windowsHostEnvironment } from "../agent-sandbox/host-windows.js";

// Synthetic CMS structures: DER for fixed parts, BER indefinite lengths where mail clients use them.
const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), length: number[] = [];
  for (let size = body.length; size > 0; size = Math.floor(size / 256)) length.unshift(size % 256);
  return Buffer.concat([Buffer.from([tag, ...(body.length < 128 ? [body.length] : [0x80 | length.length, ...length])]), body]);
};
const ber = (tag: number, ...parts: Buffer[]) => Buffer.concat([Buffer.from([tag, 0x80]), ...parts, Buffer.from([0, 0])]);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const OID = { data: "2a864886f70d010701", signed: "2a864886f70d010702", enveloped: "2a864886f70d010703", authEnveloped: "2a864886f70d0109100117", oaep: "2a864886f70d010107", rsa: "2a864886f70d010101", sha256: "608648016503040201", aes256: "60864801650304012a" };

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

test("RSA-OAEP and AES-256 enveloped data decrypts by unwrapping the content key, and a wrong key fails clearly", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = Buffer.alloc(32, 1), iv = Buffer.alloc(16, 2);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const ciphertext = Buffer.concat([cipher.update(inner), cipher.final()]);
  const issuer = der(0x30, der(0x31, der(0x30, oid("550403"), der(0x0c, Buffer.from("Synthetic CA")))));
  const wrapped = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  const oaep = der(0x30, der(0x02, Buffer.from([0])), der(0x30, issuer, der(0x02, Buffer.from([0x00, 0x8f, 0x01]))),
    der(0x30, oid(OID.oaep), der(0x30, der(0xa0, der(0x30, oid(OID.sha256), der(0x05))))), der(0x04, wrapped));
  const bySki = der(0x30, der(0x02, Buffer.from([2])), der(0x80, Buffer.from([0x0a, 0x0b])), der(0x30, oid(OID.rsa), der(0x05)), der(0x04, Buffer.alloc(256, 9)));
  const cms = der(0x30, oid(OID.enveloped), der(0xa0, der(0x30, der(0x02, Buffer.from([2])), der(0x31, oaep, bySki),
    der(0x30, oid(OID.data), der(0x30, oid(OID.aes256), der(0x04, iv)), ber(0xa0, der(0x04, ciphertext.subarray(0, 64)), der(0x04, ciphertext.subarray(64)))))));
  const unwrap = async (recipients: KeyTransport[]) => {
    assert.deepEqual(recipients.map(({ key: _key, ...item }) => item), [
      { issuer: issuer.toString("base64"), serial: "8F01", ski: null, padding: "oaep-sha256" },
      { issuer: null, serial: null, ski: "0A0B", padding: "pkcs1" },
    ]);
    return privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(recipients[0].key, "base64"));
  };
  assert.ok((await decryptWithKeyTransport(cms, unwrap)).equals(inner));
  const message = await openSmime(smimeMessage(cms, "enveloped-data"), data => decryptWithKeyTransport(data, unwrap));
  assert.ok(message.attachments[0].content.equals(pdf));
  await assert.rejects(decryptWithKeyTransport(cms, async () => Buffer.alloc(32, 3)), { code: "smime_no_certificate" });
});

test("unsupported, damaged and hostile S/MIME content fails with a readable error", async () => {
  const authEnveloped = der(0x30, oid(OID.authEnveloped), der(0xa0, der(0x30)));
  await assert.rejects(openSmime(smimeMessage(authEnveloped, "authEnveloped-data"), noDecryption), { code: "smime_unsupported" });
  await assert.rejects(openSmime(smimeMessage(Buffer.from("not a CMS structure"), "enveloped-data"), noDecryption), { code: "smime_invalid" });
  let nested = der(0x04, Buffer.from("x"));
  for (let depth = 0; depth < 200; depth++) nested = ber(0x24, nested);
  await assert.rejects(openSmime(smimeMessage(ber(0x30, oid(OID.signed), ber(0xa0, ber(0x30, der(0x02, Buffer.from([1])), der(0x31), ber(0x30, oid(OID.data), ber(0xa0, nested))))), "signed-data"), noDecryption), { code: "smime_invalid" });
});

if (process.platform === "win32") {
  // Outlook keeps S/MIME keys in the user's certificate store, through either an
  // older CryptoAPI provider or a CNG key storage provider. Test both, then remove them.
  const powershell = (script: string) => new Promise<string>((resolve, reject) => {
    const executable = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFile(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { env: windowsHostEnvironment(process.env), maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout));
  });
  test("Windows decrypts S/MIME with CryptoAPI and CNG keys from the user's certificate store", async () => {
    const output = await powershell(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$mime = [Convert]::FromBase64String('${inner.toString("base64")}')
$results = @()
foreach ($case in @(@{ Provider = 'Microsoft Enhanced RSA and AES Cryptographic Provider'; Identifier = 'IssuerAndSerialNumber' }, @{ Provider = 'Microsoft Software Key Storage Provider'; Identifier = 'SubjectKeyIdentifier' })) {
  $options = @{ Subject = 'CN=LegalWork S/MIME test'; CertStoreLocation = 'Cert:\\CurrentUser\\My'; Provider = $case.Provider; KeyAlgorithm = 'RSA'; KeyLength = 2048; KeyUsage = 'KeyEncipherment', 'DataEncipherment'; KeyExportPolicy = 'NonExportable'; NotAfter = (Get-Date).AddDays(1) }
  if ($case.Provider -notlike '*Key Storage*') { $options.KeySpec = 'KeyExchange' }
  $cert = New-SelfSignedCertificate @options
  $cms = New-Object System.Security.Cryptography.Pkcs.EnvelopedCms((New-Object System.Security.Cryptography.Pkcs.ContentInfo(,$mime)), (New-Object System.Security.Cryptography.Pkcs.AlgorithmIdentifier([System.Security.Cryptography.Oid]'2.16.840.1.101.3.4.1.42')))
  $cms.Encrypt((New-Object System.Security.Cryptography.Pkcs.CmsRecipient([System.Security.Cryptography.Pkcs.SubjectIdentifierType]$case.Identifier, $cert)))
  $results += @{ thumbprint = $cert.Thumbprint; provider = $case.Provider; cms = [Convert]::ToBase64String($cms.Encode()) }
}
ConvertTo-Json -Compress -InputObject $results
`);
    const cases: { thumbprint: string; provider: string; cms: string }[] = JSON.parse(output);
    try {
      for (const item of cases) {
        const cms = Buffer.from(item.cms, "base64");
        assert.ok((await decryptEnvelopedData(cms)).equals(inner), item.provider);
        assert.ok((await decryptWithKeyTransport(cms, unwrapWithWindowsCertificate)).equals(inner), item.provider);
      }
    } finally {
      await powershell(cases.map(item => `Remove-Item -Path 'Cert:\\CurrentUser\\My\\${item.thumbprint}' -DeleteKey`).join("\n"));
    }
  });
}
