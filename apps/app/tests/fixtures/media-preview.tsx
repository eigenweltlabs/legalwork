import assert from "node:assert/strict";
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator,
  HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
  Event: window.Event, PointerEvent: window.PointerEvent,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });

let fullscreenElement: Element | null = null;
Object.defineProperty(document, "fullscreenElement", { get: () => fullscreenElement });
Object.defineProperty(window.HTMLElement.prototype, "requestFullscreen", { value: async function (this: HTMLElement) {
  fullscreenElement = this;
  document.dispatchEvent(new window.Event("fullscreenchange"));
} });
document.exitFullscreen = async () => {
  fullscreenElement = null;
  document.dispatchEvent(new window.Event("fullscreenchange"));
};

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MediaPreview } = await import("../../src/react-app/domains/session/artifacts/media-preview");
const { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } = await import("../../src/components/ui/select");
const { t } = await import("../../src/i18n");
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const kind = process.argv[2] === "audio" ? "audio" : "video";
const popup = () => document.querySelector<HTMLElement>('[data-slot="select-content"][data-open]');
const trigger = () => {
  const element = host.querySelector<HTMLButtonElement>(`[aria-label="${t("media.playback_speed")}"]`);
  assert.ok(element);
  return element;
};
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
async function until(ready: () => boolean, message = "Expected selector state did not settle") {
  for (let i = 0; i < 50 && !ready(); i++) await settle();
  assert.ok(ready(), message);
}
async function openSpeed() {
  await act(async () => trigger().click());
  await until(() => popup() !== null);
}
async function chooseSpeed(label: string, rate: number) {
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.trim() === label);
  assert.ok(option, `Missing playback speed ${label}`);
  await act(async () => {
    option.dispatchEvent(new window.PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
    option.click();
  });
  await until(() => popup() === null, `Playback-speed menu did not close after selecting ${label}`);
  const media = host.querySelector<HTMLMediaElement>(kind);
  assert.ok(media);
  assert.equal(media.playbackRate, rate);
  // Browsers dispatch this after the playbackRate setter; Happy DOM does not.
  await act(async () => media.dispatchEvent(new window.Event("ratechange")));
  assert.equal(trigger().querySelector('[data-slot="select-value"]')?.textContent?.trim(), label);
}

try {
  await act(async () => root.render(<MediaPreview kind={kind} src="/synthetic-media" title="Synthetic media" />));
  await openSpeed();
  await chooseSpeed("1.5×", 1.5);

  if (kind === "video") {
    const player = host.querySelector('[data-media-player="video"]');
    const fullscreen = host.querySelector<HTMLButtonElement>('[aria-label="Fullscreen"]');
    assert.ok(player && fullscreen);
    await act(async () => fullscreen.click());
    assert.equal(document.fullscreenElement, player);
    await openSpeed();
    assert.ok(document.fullscreenElement?.contains(popup()), "Playback-speed options must stay inside the fullscreen player");
    await chooseSpeed("2×", 2);

    // Exercise keyboard selection against the real shared Select.
    await act(async () => {
      trigger().focus();
      trigger().dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    await until(() => popup() !== null);
    for (const key of ["Home", "ArrowDown", "Enter"]) {
      await act(async () => document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
      await settle();
    }
    await until(() => popup() === null);
    assert.equal(host.querySelector<HTMLVideoElement>("video")?.playbackRate, 0.75);
    assert.equal(document.activeElement, trigger());

    const exit = host.querySelector<HTMLButtonElement>(`[aria-label="${t("artifact.exit_fullscreen")}"]`);
    assert.ok(exit);
    await act(async () => exit.click());
    assert.equal(document.fullscreenElement, null);
    await openSpeed();
    await chooseSpeed("1×", 1);
  }

  // A Select without a custom container must keep its normal body portal.
  await act(async () => root.render(<Select defaultValue="one">
    <SelectTrigger aria-label="Default portal"><SelectValue /></SelectTrigger>
    <SelectContent><SelectItem value="one">One</SelectItem><SelectItem value="two">Two</SelectItem></SelectContent>
  </Select>));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Default portal"]')?.click());
  await until(() => popup() !== null);
  assert.equal(host.contains(popup()), false);
  console.log("Media preview playback speed passed");
} finally {
  await act(async () => root.unmount());
  await window.happyDOM.close();
}
