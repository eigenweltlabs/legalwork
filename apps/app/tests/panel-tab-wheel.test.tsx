import { expect, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window();
Object.assign(globalThis, {
  window, document: window.document, navigator: window.navigator, Node: window.Node,
  Element: window.Element, HTMLElement: window.HTMLElement, SVGElement: window.SVGElement,
  WheelEvent: window.WheelEvent, ResizeObserver: window.ResizeObserver,
  getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PanelTabScroller } = await import("../src/components/panel-tabs");

test("the wheel scrolls only the overflowing tab strip under the pointer", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<>
      <PanelTabScroller><button>First</button></PanelTabScroller>
      <PanelTabScroller><button>Second</button></PanelTabScroller>
    </>));
    const [first, second] = container.querySelectorAll("button");
    const viewport = first.parentElement!;
    Object.defineProperties(viewport, {
      clientHeight: { value: 32 },
      clientWidth: { value: 320 },
      scrollWidth: { value: 1200, configurable: true },
    });
    function wheel(eventInit: WheelEventInit) {
      // happy-dom's WheelEvent omits modifier keys from its constructor.
      const event = Object.assign(new window.WheelEvent("wheel", { bubbles: true, cancelable: true }), eventInit);
      first.dispatchEvent(event);
      return event.defaultPrevented;
    }

    expect(wheel({ deltaY: 100 })).toBe(true);
    expect(viewport.scrollLeft).toBe(100);
    expect(second.parentElement!.scrollLeft).toBe(0);
    expect(wheel({ deltaY: -2, deltaMode: WheelEvent.DOM_DELTA_LINE })).toBe(true);
    expect(viewport.scrollLeft).toBe(36);
    expect(wheel({ deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_PAGE })).toBe(true);
    expect(viewport.scrollLeft).toBe(356);

    expect(wheel({ deltaX: 40, deltaY: 3 })).toBe(false);
    expect(wheel({ deltaY: 40, ctrlKey: true })).toBe(false);
    expect(wheel({ deltaY: 40, metaKey: true })).toBe(false);
    expect(viewport.scrollLeft).toBe(356);
    Object.defineProperty(viewport, "scrollWidth", { value: 320 });
    viewport.scrollLeft = 0;
    expect(wheel({ deltaY: 100 })).toBe(false);
    expect(viewport.scrollLeft).toBe(0);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
