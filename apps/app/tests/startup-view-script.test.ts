import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";

const script = readFileSync(new URL("../public/startup-view.js", import.meta.url), "utf8");
const labels = { pinned: "Pinned", projects: "Projects", recent: "Recent", status: "Starting", projectFallback: "Project", navigation: "Nav", opensWhenReady: "Opens when ready", opening: "Opening {name}" };

function run(snapshot: unknown, options: { electron?: boolean; hash?: string } = {}) {
  const window = new Window({ url: `file:///app/index.html${options.hash ?? ""}` });
  if (options.electron !== false) Object.assign(window, { __LEGALWORK_ELECTRON__: {} });
  if (snapshot !== undefined) window.localStorage.setItem("legalwork.startup-snapshot.v1", typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot));
  window.eval(script);
  return window.document;
}

const snapshot = {
  version: 1, savedAt: 1, selectedProjectId: "ws_a", pinnedIds: ["c2"], labels,
  projects: [{ id: "ws_a", name: "<img src=x onerror=alert(1)>", wiki: false, chats: [{ id: "c1", title: "<b>bold</b>", updated: 2 }, { id: "c2", title: "Pinned chat", updated: 1 }] }],
};

test("the saved view is drawn as plain text, never as markup", () => {
  const document = run(snapshot);
  const view = document.getElementById("lw-startup-static");
  expect(view).not.toBeNull();
  expect(document.querySelector("img")).toBeNull();
  expect(document.querySelector("b")).toBeNull();
  expect(view?.textContent).toContain("<img src=x onerror=alert(1)>");
  expect(view?.textContent).toContain("<b>bold</b>");
  expect([...document.querySelectorAll("[data-sidebar-project]")].map(row => row.getAttribute("data-sidebar-project"))).toEqual(["ws_a"]);
});

test("a click only remembers what to open", () => {
  const document = run(snapshot);
  const button = document.querySelector('[data-sidebar-project="ws_a"] button');
  if (!button || !("click" in button) || typeof button.click !== "function") throw new Error("no project button");
  button.click();
  const view = document.getElementById("lw-startup-static");
  expect(view?.getAttribute("data-intent-workspace")).toBe("ws_a");
  expect(view?.textContent).toContain("Opens when ready");
});

test("nothing is drawn outside the main desktop window or from a damaged or older snapshot", () => {
  expect(run(snapshot, { electron: false }).getElementById("lw-startup-static")).toBeNull();
  expect(run(snapshot, { hash: "#/workspace/ws_a/session" }).getElementById("lw-startup-static")).toBeNull();
  expect(run("{damaged").getElementById("lw-startup-static")).toBeNull();
  expect(run({ ...snapshot, labels: undefined }).getElementById("lw-startup-static")).toBeNull();
  expect(run({ ...snapshot, projects: [{ id: 3 }] }).getElementById("lw-startup-static")).toBeNull();
});
