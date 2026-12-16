import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StartupSkeleton } from "../src/react-app/shell/startup-skeleton";

const script = readFileSync(new URL("../public/startup-view.js", import.meta.url), "utf8");
type Start = { electron?: boolean; hash?: string; storage?: Record<string, string>; cookie?: string };

function run(options: Start = {}) {
  const window = new Window({ url: `http://localhost/index.html${options.hash ?? ""}` });
  if (options.electron !== false) Object.assign(window, { __LEGALWORK_ELECTRON__: {} });
  for (const [key, value] of Object.entries(options.storage ?? {})) window.localStorage.setItem(key, value);
  if (options.cookie) window.document.cookie = options.cookie;
  window.eval(script);
  return window;
}

/** Every element as the browser sees it: tag, attributes and styles, in document order. */
function outline(root: { querySelectorAll(selector: string): Iterable<{ tagName: string; attributes: Iterable<{ name: string; value: string }>; style: { cssText: string } }> }) {
  return [...root.querySelectorAll("*")].map(element => [element.tagName,
    [...element.attributes].filter(attribute => attribute.name !== "style").map(attribute => `${attribute.name}=${attribute.value}`).sort().join(" "),
    element.style.cssText].join(" | "));
}

function appOutline(sidebarOpen: boolean, sidebarWidth: number) {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(createElement(StartupSkeleton, { sidebarOpen, sidebarWidth, message: "" }));
  return outline(document.body);
}

const view = (options?: Start) => run(options).document.getElementById("lw-startup-static");
const sidebarWidth = (options: Start) => view(options)?.querySelector(".lw-chat-sidebar")?.getAttribute("style");

test("the page draws the same frame as the app, so nothing moves when the app takes over", () => {
  const closed = view({ cookie: "sidebar_state=false" });
  const open = view({ storage: { "legalwork:ui-state:v1": JSON.stringify({ workspaceLeftSidebarWidth: 300 }) } });
  if (!open || !closed) throw new Error("no start view");
  expect(outline(open)).toEqual(appOutline(true, 300));
  expect(outline(closed)).toEqual(appOutline(false, 220));
  expect(open.querySelector(".lw-chat-sidebar")).not.toBeNull();
  expect(closed.querySelector(".lw-chat-sidebar")).toBeNull();
});

test("the sidebar gets the width the app will use", () => {
  expect(sidebarWidth({})).toContain("width: 220px");
  expect(sidebarWidth({ storage: { "legalwork:ui-state:v1": JSON.stringify({ workspaceLeftSidebarWidth: 9999 }) } })).toContain("width: 420px");
  expect(sidebarWidth({ storage: { "legalwork:ui-state:v1": "{}", "legalwork.workspace-shell.left-width.v1": "250" } })).toContain("width: 250px");
  expect(sidebarWidth({ storage: { "legalwork:ui-state:v1": "{damaged" }, cookie: "sidebar_state=false" })).toContain("width: 220px");
});

test("the frame shows no saved content, and the names an earlier version kept are deleted", () => {
  const storage = { "legalwork.startup-snapshot.v1": JSON.stringify({ projects: [{ id: "ws_a", name: "Project Alpha", chats: [{ id: "c1", title: "Chat one" }] }] }) };
  const window = run({ storage });
  expect(window.document.getElementById("lw-startup-static")?.textContent).toBe("");
  expect(window.localStorage.getItem("legalwork.startup-snapshot.v1")).toBeNull();
  expect(run({ storage, electron: false }).localStorage.getItem("legalwork.startup-snapshot.v1")).toBeNull();
});

test("nothing is drawn outside the main desktop window", () => {
  expect(view({ electron: false })).toBeNull();
  expect(view({ hash: "#/workspace/ws_a/session" })).toBeNull();
  expect(view({ hash: "#/home" })).not.toBeNull();
});
