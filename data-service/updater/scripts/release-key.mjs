#!/usr/bin/env node
// Eigenwelt's data service release key (docs/data-service.md, Releasing).
//
//   node data-service/updater/scripts/release-key.mjs new <private-key.pem>
//     Makes a key pair: the private key goes to the file (keep it only as the GitHub
//     secret DATA_SERVICE_RELEASE_SIGNING_KEY), the public key is printed for
//     DATA_SERVICE_RELEASE_KEYS in the data-service-core package (src/contract/data-service.ts).
//
//   DATA_SERVICE_RELEASE_SIGNING_KEY=<pem> node data-service/updater/scripts/release-key.mjs sign <version> <image@sha256:digest> <minimum> > release.json
//     Signs a release manifest. It refuses unless the key is one firms' updaters accept.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fail = (message) => { console.error(message); process.exit(1); };
const [command, ...args] = process.argv.slice(2);

/** The keys updaters accept: data-service-core's, or DATA_SERVICE_RELEASE_PUBLIC_KEYS for a test setup, never in the release workflow. */
function acceptedKeys() {
  const configured = process.env.GITHUB_ACTIONS === "true" ? [] : process.env.DATA_SERVICE_RELEASE_PUBLIC_KEYS?.split(",").map((key) => key.trim()).filter(Boolean);
  if (configured?.length) return configured;
  // Read from the checkout, not resolved as a package: the release workflow signs
  // without installing any dependencies next to the signing key.
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../core/src/contract/data-service.ts");
  const list = readFileSync(file, "utf8").match(/DATA_SERVICE_RELEASE_KEYS(?:: readonly string\[\])? = \[([^\]]*)\]/);
  if (!list) fail(`could not read DATA_SERVICE_RELEASE_KEYS from ${file}`);
  return [...list[1].matchAll(/"([A-Za-z0-9_-]{43})"/g)].map((match) => match[1]);
}

if (command === "new") {
  const [file] = args;
  if (!file) fail("usage: release-key.mjs new <private-key.pem>");
  if (existsSync(file)) fail(`${file} exists; a release key is made once`);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  console.log(publicKey.export({ format: "jwk" }).x);
} else if (command === "sign") {
  const [version, image, minimum] = args;
  if (!version || !image || !minimum) fail("usage: release-key.mjs sign <version> <image@sha256:digest> <minimum>");
  const pem = process.env.DATA_SERVICE_RELEASE_SIGNING_KEY;
  if (!pem?.trim()) fail("DATA_SERVICE_RELEASE_SIGNING_KEY is not set");
  const privateKey = createPrivateKey(pem);
  const x = createPublicKey(privateKey).export({ format: "jwk" }).x;
  if (!acceptedKeys().includes(x)) fail("this key is not in DATA_SERVICE_RELEASE_KEYS: updaters would refuse the release");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(minimum)) fail("versions are like 1.4.0");
  if (!/^[a-z0-9][a-z0-9.\-_/:]*@sha256:[a-f0-9]{64}$/.test(image)) fail("the image is named by digest: <repository>@sha256:<digest>");
  const core = (v) => v.split("-")[0].split(".").map(Number);
  const [a, b] = [core(minimum), core(version)];
  const above = a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] !== b[2] ? a[2] > b[2] : minimum.includes("-") ? false : version.includes("-");
  if (above) fail(`the oldest supported version ${minimum} is above ${version}: every firm would pause with no release to update to`);
  const manifest = JSON.stringify({ version, image, minimum, releasedAt: new Date().toISOString() });
  console.log(JSON.stringify({ manifest, signature: sign(null, Buffer.from(manifest), privateKey).toString("base64url") }, null, 2));
} else {
  fail("usage: release-key.mjs new <private-key.pem> | sign <version> <image@sha256:digest> <minimum>");
}
