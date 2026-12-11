/**
 * Decrypts S/MIME email (CMS enveloped data) through crypt32 with the
 * recipient's certificate from the user's or the computer's personal store.
 * Windows opens the private key in its CryptoAPI or CNG provider and decrypts
 * the content; the key never leaves its provider. Opening a key can show a
 * smart card PIN or key password prompt, so those calls run on Koffi's worker
 * threads and never block the server.
 * https://learn.microsoft.com/windows/win32/api/wincrypt/ns-wincrypt-cmsg_ctrl_key_trans_decrypt_para
 */
import type * as KoffiModule from "koffi";
import { hresultError, loadKoffi } from "./index.js";

type Koffi = typeof KoffiModule;
type Pointer = NonNullable<unknown>;
type NativeFunction = ReturnType<KoffiModule.LibraryHandle["func"]>;

export type WindowsSmime = {
  /** The decrypted content. Throws an error whose `code` is the Windows error, e.g. CRYPT_E_NO_DECRYPT_CERT. */
  decrypt(envelopedData: Buffer): Promise<Buffer>;
};

const ENCODING = 0x00010001; // X509_ASN_ENCODING | PKCS_7_ASN_ENCODING
const CERT_STORE_PROV_SYSTEM_W = 10;
const STORE_LOCATIONS = [0x00010000, 0x00020000]; // CERT_SYSTEM_STORE_CURRENT_USER, CERT_SYSTEM_STORE_LOCAL_MACHINE
const STORE_FLAGS = 0x00008000 | 0x00004000; // CERT_STORE_READONLY_FLAG | CERT_STORE_OPEN_EXISTING_FLAG
const CMSG_TYPE_PARAM = 1, CMSG_CONTENT_PARAM = 2, CMSG_CMS_RECIPIENT_COUNT_PARAM = 33, CMSG_CMS_RECIPIENT_INFO_PARAM = 36;
const CMSG_ENVELOPED = 3, CMSG_KEY_TRANS_RECIPIENT = 1, CMSG_CTRL_KEY_TRANS_DECRYPT = 16;
const CERT_FIND_CERT_ID = 0x00100000;
const CRYPT_ACQUIRE_ALLOW_NCRYPT_KEY_FLAG = 0x00010000;
const CERT_NCRYPT_KEY_SPEC = 0xffffffff;
const CRYPT_E_NO_DECRYPT_CERT = 0x8009200c;
const CRYPT_E_UNEXPECTED_MSG_TYPE = 0x8009200a;

function createBindings(koffi: Koffi): WindowsSmime {
  const crypt32 = koffi.load("crypt32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const advapi32 = koffi.load("advapi32.dll");
  const ncrypt = koffi.load("ncrypt.dll");

  const DECRYPT_PARA = koffi.struct("LW_CMSG_CTRL_KEY_TRANS_DECRYPT_PARA", { cbSize: "uint32", hKey: "uintptr_t", dwKeySpec: "uint32", pKeyTrans: "uintptr_t", dwRecipientIndex: "uint32" });
  const paraSize = koffi.sizeof(DECRYPT_PARA);
  const pointerSize = koffi.sizeof("void *");

  const GetLastError: () => number = kernel32.func("uint32 __stdcall GetLastError()");
  const CertOpenStore: (provider: number, encoding: number, prov: number, flags: number, name: string) => number =
    crypt32.func("intptr_t __stdcall CertOpenStore(intptr_t provider, uint32 encoding, intptr_t prov, uint32 flags, str16 name)");
  const CertCloseStore: (store: number, flags: number) => number = crypt32.func("int __stdcall CertCloseStore(intptr_t store, uint32 flags)");
  const CertFindCertificateInStore: (store: number, encoding: number, flags: number, type: number, para: number, previous: number) => number =
    crypt32.func("intptr_t __stdcall CertFindCertificateInStore(intptr_t store, uint32 encoding, uint32 flags, uint32 type, intptr_t para, intptr_t previous)");
  const CertFreeCertificateContext: (cert: number) => number = crypt32.func("int __stdcall CertFreeCertificateContext(intptr_t cert)");
  const CryptMsgOpenToDecode: (encoding: number, flags: number, type: number, prov: number, recipient: null, stream: null) => number =
    crypt32.func("intptr_t __stdcall CryptMsgOpenToDecode(uint32 encoding, uint32 flags, uint32 type, intptr_t prov, void *recipient, void *stream)");
  const CryptMsgUpdate: (message: number, data: Buffer, size: number, final: number) => number =
    crypt32.func("int __stdcall CryptMsgUpdate(intptr_t message, void *data, uint32 size, int final)");
  const CryptMsgGetParam: (message: number, type: number, index: number, data: Pointer | null, size: [number]) => number =
    crypt32.func("int __stdcall CryptMsgGetParam(intptr_t message, uint32 type, uint32 index, void *data, _Inout_ uint32 *size)");
  const CryptMsgClose: (message: number) => number = crypt32.func("int __stdcall CryptMsgClose(intptr_t message)");
  const CryptReleaseContext: (prov: number, flags: number) => number = advapi32.func("int __stdcall CryptReleaseContext(uintptr_t prov, uint32 flags)");
  const NCryptFreeObject: (key: number) => number = ncrypt.func("int32 __stdcall NCryptFreeObject(uintptr_t key)");
  // Called on a worker thread: they may wait for a PIN or password.
  const CryptAcquireCertificatePrivateKey = crypt32.func("int __stdcall CryptAcquireCertificatePrivateKey(intptr_t cert, uint32 flags, void *para, void *key, void *keySpec, void *callerFree)");
  const CryptMsgControl = crypt32.func("int __stdcall CryptMsgControl(intptr_t message, uint32 flags, uint32 type, LW_CMSG_CTRL_KEY_TRANS_DECRYPT_PARA *para)");

  // 0 when the call succeeded, else its error. Koffi restores GetLastError for async callbacks.
  const inWorker = (fn: NativeFunction, ...args: unknown[]) => new Promise<number>((resolve, reject) => {
    fn.async(...args, (error: unknown, ok: number) => error ? reject(error) : resolve(ok ? 0 : GetLastError() || CRYPT_E_NO_DECRYPT_CERT));
  });

  function param(message: number, type: number, index: number) {
    const size: [number] = [0];
    if (!CryptMsgGetParam(message, type, index, null, size)) throw hresultError("CryptMsgGetParam", GetLastError());
    const data = Buffer.alloc(size[0]);
    if (!CryptMsgGetParam(message, type, index, data, size)) throw hresultError("CryptMsgGetParam", GetLastError());
    return data.subarray(0, size[0]);
  }

  async function decryptWith(message: number, cert: number, keyTrans: number, index: number) {
    const key = Buffer.alloc(8), keySpec = Buffer.alloc(4), callerFree = Buffer.alloc(4);
    const opened = await inWorker(CryptAcquireCertificatePrivateKey, cert, CRYPT_ACQUIRE_ALLOW_NCRYPT_KEY_FLAG, null, key, keySpec, callerFree);
    if (opened) return opened;
    const handle = Number(koffi.decode(key, "uintptr_t")), spec = keySpec.readUInt32LE(0);
    try {
      // A CNG key handle goes in the same field as a CryptoAPI provider; Windows tells them apart.
      return await inWorker(CryptMsgControl, message, 0, CMSG_CTRL_KEY_TRANS_DECRYPT, { cbSize: paraSize, hKey: handle, dwKeySpec: spec, pKeyTrans: keyTrans, dwRecipientIndex: index });
    } finally {
      if (callerFree.readInt32LE(0)) { if (spec === CERT_NCRYPT_KEY_SPEC) NCryptFreeObject(handle); else CryptReleaseContext(handle, 0); }
    }
  }

  return {
    async decrypt(envelopedData) {
      const message = CryptMsgOpenToDecode(ENCODING, 0, 0, 0, null, null);
      if (!message) throw hresultError("CryptMsgOpenToDecode", GetLastError());
      const stores = STORE_LOCATIONS.map(location => CertOpenStore(CERT_STORE_PROV_SYSTEM_W, 0, 0, location | STORE_FLAGS, "MY")).filter(Boolean);
      try {
        if (!CryptMsgUpdate(message, envelopedData, envelopedData.length, 1)) throw hresultError("CryptMsgUpdate", GetLastError());
        if (param(message, CMSG_TYPE_PARAM, 0).readUInt32LE(0) !== CMSG_ENVELOPED) throw hresultError("CryptMsgGetParam", CRYPT_E_UNEXPECTED_MSG_TYPE);
        let failure = CRYPT_E_NO_DECRYPT_CERT;
        const recipients = param(message, CMSG_CMS_RECIPIENT_COUNT_PARAM, 0).readUInt32LE(0);
        for (let index = 0; index < recipients; index++) {
          const size: [number] = [0];
          if (!CryptMsgGetParam(message, CMSG_CMS_RECIPIENT_INFO_PARAM, index, null, size)) continue;
          // The recipient info points into itself: keep it in native memory until decryption is done.
          const info = koffi.alloc("uint8", size[0]);
          try {
            if (!CryptMsgGetParam(message, CMSG_CMS_RECIPIENT_INFO_PARAM, index, info, size) || koffi.decode(info, "uint32") !== CMSG_KEY_TRANS_RECIPIENT) continue;
            // CMSG_CMS_RECIPIENT_INFO and CMSG_KEY_TRANS_RECIPIENT_INFO each start with a DWORD
            // padded to pointer alignment: then the key-transport pointer, and the CERT_ID.
            const keyTrans = Number(koffi.decode(info, pointerSize, "uintptr_t"));
            for (const store of stores) {
              const cert = CertFindCertificateInStore(store, ENCODING, 0, CERT_FIND_CERT_ID, keyTrans + pointerSize, 0);
              if (!cert) continue;
              try {
                const result = await decryptWith(message, cert, keyTrans, index);
                if (!result) return Buffer.from(param(message, CMSG_CONTENT_PARAM, 0));
                failure = result;
              } finally { CertFreeCertificateContext(cert); }
            }
          } finally { koffi.free(info); }
        }
        throw hresultError("CryptMsgControl", failure);
      } finally {
        for (const store of stores) CertCloseStore(store, 0);
        CryptMsgClose(message);
      }
    },
  };
}

let bindings: WindowsSmime | null | undefined;

/** S/MIME decryption through crypt32, or null on other platforms or when Koffi cannot load. */
export function windowsSmime(): WindowsSmime | null {
  if (bindings !== undefined) return bindings;
  const koffi = loadKoffi();
  bindings = null;
  if (!koffi) return bindings;
  try { bindings = createBindings(koffi); }
  catch (error) {
    console.warn(`[windows-native] Could not bind S/MIME functions: ${error instanceof Error ? error.message : String(error)}`);
  }
  return bindings;
}
