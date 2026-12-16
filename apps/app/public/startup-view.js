// Draws the app's empty frame (react-app/shell/startup-skeleton.tsx, same markup) as soon as the page has its styles,
// before the app bundle has loaded; the app replaces it once its own start screen is on screen (takeOverStaticStartView).
// It shows no saved content. Read: the sidebar's width and whether it is open, the way shell/ui-state-store.ts reads them.
(function () {
  "use strict";
  try {
    // Earlier versions kept project names and chat titles here for the start view.
    window.localStorage.removeItem("legalwork.startup-snapshot.v1");
    // Main window only: project and chat windows open on a route of their own.
    if (!window.__LEGALWORK_ELECTRON__ || (location.hash && location.hash !== "#/" && location.hash !== "#/home") || document.getElementById("lw-startup-static")) return;
    var sidebarWidth = 220, sidebarOpen = true;
    try {
      var raw = window.localStorage.getItem("legalwork:ui-state:v1");
      var cookie = document.cookie.split("; ").filter(function (row) { return row.indexOf("sidebar_state=") === 0; })[0];
      var legacy = Number(window.localStorage.getItem("legalwork.workspace-shell.left-width.v1"));
      var saved = raw ? JSON.parse(raw).workspaceLeftSidebarWidth : undefined;
      var width = typeof saved === "number" && isFinite(saved) ? saved : isFinite(legacy) ? legacy : 220;
      sidebarWidth = Math.min(420, Math.max(220, width));
      sidebarOpen = cookie ? cookie.slice("sidebar_state=".length) === "true" : true;
    } catch (error) {
      // Damaged settings: the app starts with the default sidebar too.
    }

    var el = function (tag, className, parent) {
      var node = document.createElement(tag);
      node.className = className;
      if (parent) parent.appendChild(node);
      return node;
    };
    var bar = function (className, parent) { el("div", "motion-safe:animate-pulse rounded-[var(--lw-radius-md)] bg-foreground/10 " + className, parent).setAttribute("data-slot", "skeleton"); };
    var railSlots = function (count, parent) { for (var i = 0; i < count; i++) bar("size-[18px]", el("div", "flex size-9 items-center justify-center", parent)); };
    var row = function (className, parent) { bar(className, el("div", "flex h-8 items-center px-3", parent)); };

    var root = el("div", "fixed inset-0 z-[1000] flex overflow-y-auto bg-dls-surface transition-opacity duration-[160ms] pointer-events-auto opacity-100");
    root.id = "lw-startup-static";
    root.setAttribute("role", "status"); root.setAttribute("aria-live", "polite"); root.setAttribute("aria-busy", "true");
    var frame = el("div", "lw-window-frame flex min-w-0 flex-1 flex-col", root);
    frame.setAttribute("data-startup-skeleton", "true");
    var shell = el("div", "lw-workspace-shell flex min-h-0 flex-1", frame);
    shell.setAttribute("data-sidebar-visible", String(sidebarOpen));

    var rail = el("div", "flex w-[var(--lw-window-left-rail-width)] shrink-0 flex-col items-center gap-1.5 px-1 py-2", shell);
    rail.setAttribute("aria-hidden", "true");
    railSlots(5, rail);
    railSlots(2, el("div", "mt-auto flex shrink-0 flex-col items-center gap-1.5 pt-4", rail));

    if (sidebarOpen) {
      var sidebar = el("div", "lw-chat-sidebar flex shrink-0 flex-col", shell);
      sidebar.style.width = sidebarWidth + "px"; sidebar.style.borderRightColor = "var(--lw-border)";
      sidebar.setAttribute("aria-hidden", "true");
      var brand = el("div", "flex items-center gap-2.5 px-5 py-2", sidebar);
      bar("size-8", brand); bar("h-4 w-24", brand);
      bar("h-8", el("div", "px-2 pb-3 pt-2", sidebar));
      var rows = el("div", "px-2 pt-1", sidebar);
      row("h-3 w-16", rows);
      ["w-3/4", "w-1/2", "w-2/3", "w-3/5", "w-1/2", "w-2/5"].forEach(function (width) { row("h-3.5 " + width, rows); });
    }

    var surface = el("div", "lw-workspace-surface flex min-w-0 flex-1 flex-col items-center justify-center gap-4 px-6 text-center", el("div", "lw-session-workspace flex min-w-0 flex-1", shell));
    var ticker = el("div", "inline-grid ", surface);
    ticker.style.gridTemplateColumns = "repeat(3, 3px)"; ticker.style.gap = "2px"; ticker.style.width = "13px"; ticker.style.height = "13px";
    ticker.setAttribute("role", "presentation"); ticker.setAttribute("aria-hidden", "true");
    [0, 1, 2, 5, 8, 7, 6, 3, 4].forEach(function (step) {
      var dot = el("span", "ow-dot-ticker rounded-full", ticker);
      dot.style.width = "3px"; dot.style.height = "3px"; dot.style.animationDelay = (step * (1.6 / 9)).toFixed(3) + "s";
    });
    // The app writes its status line here once its texts have loaded.
    el("div", "min-h-5 text-[12px] leading-5 text-dls-secondary", surface);

    document.body.appendChild(root);
    requestAnimationFrame(function () { performance.mark("legalwork:startup-static"); });
  } catch (error) {
    // Storage that cannot be read: the app's own start screen follows.
  }
})();
