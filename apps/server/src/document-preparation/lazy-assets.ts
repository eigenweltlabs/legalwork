/**
 * The native canvas (Skia, a 27 MB library) and the PDF assets (6.5 MB of
 * packed fonts, CMaps and WebAssembly) load with the first document or image
 * that needs them, not with the server.
 */
let canvas: Promise<typeof import("@napi-rs/canvas")> | undefined;
let assets: Promise<typeof import("./pdf-assets.js")> | undefined;

export function nativeCanvas() {
  return canvas ??= import("@napi-rs/canvas");
}

export async function pdfAsset(name: string) {
  return (await (assets ??= import("./pdf-assets.js"))).pdfAsset(name);
}
