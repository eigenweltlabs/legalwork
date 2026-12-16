/** @jsxImportSource react */
import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  Node: window.Node,
  getComputedStyle: window.getComputedStyle.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TabDropZone } = await import("../src/react-app/domains/session/panel/side-panel");

function nativeTabEvent(type: string) {
  const dataTransfer = new window.DataTransfer();
  dataTransfer.setData("application/x-legalwork-panel-tab", "gamma");
  return Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), {
    clientX: -10,
    clientY: 0,
    dataTransfer,
  });
}

const visibleShields = () => document.querySelectorAll("[data-viewer-drag-shield]:not([hidden])");

test("dropping a tab releases both document shields before tab insertion, even without dragend", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const source = document.body.appendChild(document.createElement("div"));
  source.id = "gamma";
  const root = createRoot(container);
  const dragging = { id: "gamma", pane: "right" };
  const onDrop = mock(() => {});
  const onTabInsert = mock(() => {
    expect(visibleShields()).toHaveLength(0);
    source.remove();
  });

  try {
    await act(async () => root.render(<>
      <TabDropZone pane="left" dragging={dragging} label="Left tab strip" onDrop={onDrop} onTabInsert={onTabInsert}>
        <div><div className="lw-panel-tab-list">
          <div className="lw-panel-tab-item"><button data-panel-tab-id="beta">Beta</button></div>
        </div></div>
      </TabDropZone>
      <TabDropZone pane="left" dragging={dragging} label="Left document" onDrop={onDrop} inset><iframe title="Beta" /></TabDropZone>
      <TabDropZone pane="right" dragging={dragging} label="Right document" onDrop={onDrop} inset><iframe title="Gamma" /></TabDropZone>
    </>));
    const target = container.querySelector("button")!;
    await act(async () => {
      target.dispatchEvent(nativeTabEvent("dragenter"));
      target.dispatchEvent(nativeTabEvent("dragover"));
    });
    expect(visibleShields()).toHaveLength(2);
    expect(container.querySelector(".lw-tab-drop-placeholder")).not.toBeNull();

    await act(async () => { target.dispatchEvent(nativeTabEvent("drop")); });

    expect(onTabInsert).toHaveBeenCalledWith("gamma", "beta");
    expect(onDrop).not.toHaveBeenCalled();
    expect(visibleShields()).toHaveLength(0);
    expect(container.querySelector(".lw-tab-drop-placeholder")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    source.remove();
    container.remove();
  }
});

test("resuming pointer input clears a shield when the browser omits the drag completion events", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  try {
    await act(async () => root.render(
      <TabDropZone pane="left" dragging={null} label="Document" onDrop={() => {}} inset><iframe title="Beta" /></TabDropZone>,
    ));
    await act(async () => { container.dispatchEvent(nativeTabEvent("dragenter")); });
    const shield = visibleShields()[0];
    expect(shield).toBeDefined();

    await act(async () => {
      shield.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true }));
      expect(visibleShields()).toHaveLength(0);
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
