import { isElectronRuntime } from "@/app/utils";

export function getElectronBrowser() {
  if (!isElectronRuntime()) {
    return null;
  }

  return window.__LEGALWORK_ELECTRON__?.browser ?? null;
}

// Bounds and points are sent in renderer CSS pixels. The Electron main process
// converts them to window device-independent pixels using the authoritative
// webContents zoom factor at apply time, so the renderer never needs to track
// (and can never disagree with) the real zoom state.
export function getNativeMenuPoint(
  el: HTMLElement | null,
  point?: { clientX: number; clientY: number },
) {
  if (point) {
    return { x: point.clientX, y: point.clientY };
  }

  if (!el) {
    return undefined;
  }

  const rect = el.getBoundingClientRect();

  return {
    x: rect.left + 8,
    y: rect.bottom + 4,
  };
}

/** A window corner a native page view reaches, drawn over the view by the desktop app. */
export type WindowCorner = {
  side: "left" | "right"; x: number; y: number; radius: number; fill: string; stroke: string;
  /** The window's bottom line runs straight under this curve (beside the open sidebar). */
  flatBottom: boolean;
};

export function computeBounds(el: HTMLElement) {
  const rect = insideSurfaceBorder(el, el.getBoundingClientRect());

  return {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    corners: windowCorners(el, rect),
  };
}

/** A native view would cover the workspace surface's border lines; keep it inside them. */
function insideSurfaceBorder(el: HTMLElement, rect: DOMRect): DOMRect {
  const surface = el.closest<HTMLElement>(".lw-workspace-surface");
  if (!surface) return rect;
  const edge = surface.getBoundingClientRect();
  const style = getComputedStyle(surface);
  const left = Math.max(rect.left, edge.left + parseFloat(style.borderLeftWidth));
  const top = Math.max(rect.top, edge.top + parseFloat(style.borderTopWidth));
  const right = Math.min(rect.right, edge.right - parseFloat(style.borderRightWidth));
  const bottom = Math.min(rect.bottom, edge.bottom - parseFloat(style.borderBottomWidth));
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}

/**
 * A native page view draws over the page, so CSS cannot round it where it reaches
 * the rounded bottom corners of the workspace surface. Report those corners (their
 * box and the colours around them) so the desktop app can draw them on top.
 */
function windowCorners(el: HTMLElement, rect: DOMRect): WindowCorner[] {
  const surface = el.closest<HTMLElement>(".lw-workspace-surface");
  const shell = surface?.closest<HTMLElement>(".lw-workspace-shell");
  if (!surface || !shell) return [];
  const style = getComputedStyle(shell);
  const radius = parseFloat(style.getPropertyValue("--lw-window-curve"));
  if (!(radius > 0)) return [];
  const edge = surface.getBoundingClientRect();
  const stroke = style.getPropertyValue("--lw-border").trim();
  const chrome = style.getPropertyValue("--lw-window-chrome").trim();
  // Beside the open sidebar the left curve is drawn 1px outside the surface, over the sidebar's fill.
  const besideSidebar = shell.dataset.sidebarVisible === "true";
  const left = besideSidebar ? edge.left - 1 : edge.left;
  const y = edge.bottom - radius;
  if (rect.bottom <= y) return [];
  const corners: WindowCorner[] = [];
  if (rect.left < left + radius) corners.push({ side: "left", x: left, y, radius, stroke, flatBottom: besideSidebar, fill: besideSidebar ? style.getPropertyValue("--lw-chat-sidebar-fill").trim() : chrome });
  if (rect.right > edge.right - radius) corners.push({ side: "right", x: edge.right - radius, y, radius, stroke, flatBottom: false, fill: chrome });
  return corners;
}

export function sameBounds(
  left: { x: number; y: number; width: number; height: number; corners?: WindowCorner[] } | null,
  right: { x: number; y: number; width: number; height: number; corners?: WindowCorner[] },
) {
  return Boolean(
    left &&
      JSON.stringify(left.corners ?? []) === JSON.stringify(right.corners ?? []) &&
      left.x === right.x &&
      left.y === right.y &&
      left.width === right.width &&
      left.height === right.height,
  );
}

export function hasNativeBrowserOccluder() {
  const overlays = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-viewer-drop-overlay], [data-slot="dropdown-menu-content"], [data-slot="context-menu-content"]');
  for (const overlay of overlays) {
    if (!(overlay instanceof HTMLElement)) {
      continue;
    }

    if (overlay.offsetParent !== null || overlay.getClientRects().length > 0) {
      return true;
    }
  }
  return false;
}
