import { expect, test } from "bun:test";

import { APP_FRAME_CSP, APP_FRAME_DOCUMENT, APP_FRAME_INTERNET_CSP, APP_FRAME_INTERNET_DOCUMENT, appFrameDocument } from "./document";

const directives = (csp: string) => new Map(csp.split("; ").map((directive) => {
  const [name = "", ...values] = directive.split(" ");
  return [name, values.join(" ")] as const;
}));

test("internet access opens requests over HTTPS and WSS, and changes nothing else in the frame", () => {
  const offline = directives(APP_FRAME_CSP), online = directives(APP_FRAME_INTERNET_CSP);
  expect(offline.get("connect-src")).toBe("'none'");
  expect(online.get("connect-src")).toBe("https: wss:");
  expect([...online].filter(([name]) => name !== "connect-src")).toEqual([...offline].filter(([name]) => name !== "connect-src"));
  // Scripts, styles, images and fonts never come from a URL, with or without it.
  expect(online.get("script-src")).toBe("'unsafe-inline' blob:");
  expect(online.get("img-src")).toBe("data: blob:");
  expect(appFrameDocument(false)).toBe(APP_FRAME_DOCUMENT);
  expect(appFrameDocument(true)).toBe(APP_FRAME_INTERNET_DOCUMENT);
  expect(APP_FRAME_INTERNET_DOCUMENT).toBe(APP_FRAME_DOCUMENT.replace(APP_FRAME_CSP, APP_FRAME_INTERNET_CSP));
});
