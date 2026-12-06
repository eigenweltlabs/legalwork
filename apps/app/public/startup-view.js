// Draws the saved start view (react-app/shell/startup-shell.tsx) as soon as the page has its styles, before the app bundle
// has loaded; the app replaces it once its own start screen is on screen (takeOverStaticStartView). Display only: every
// saved text goes in through textContent, nothing is parsed as HTML, nothing is sent anywhere. A click only remembers what
// to open (data-intent-*), which the app takes over. Anything unexpected in the snapshot: draw nothing.
(function () {
  "use strict";
  try {
    // Main window only: project and chat windows open on a route of their own.
    if (!window.__LEGALWORK_ELECTRON__ || (location.hash && location.hash !== "#/" && location.hash !== "#/home") || document.getElementById("lw-startup-static")) return;
    var raw = window.localStorage.getItem("legalwork.startup-snapshot.v1");
    if (!raw) return;
    var snap = JSON.parse(raw);
    var str = function (value) { return typeof value === "string"; };
    if (!snap || snap.version !== 1 || !Array.isArray(snap.projects) || !snap.projects.length || !Array.isArray(snap.pinnedIds)) return;
    var labels = snap.labels;
    if (!labels || !["pinned", "projects", "recent", "status", "projectFallback", "navigation", "opensWhenReady", "opening"].every(function (key) { return str(labels[key]); })) return;
    var projects = snap.projects.filter(function (p) { return p && str(p.id) && str(p.name) && Array.isArray(p.chats); });
    if (projects.length !== snap.projects.length) return;

    var el = function (tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    var icon = function (size) { var node = el("span", size + " shrink-0"); node.setAttribute("aria-hidden", "true"); return node; };
    var ticker = function () {
      var grid = el("div", "inline-grid ");
      grid.style.gridTemplateColumns = "repeat(3, 2px)"; grid.style.gap = "2px"; grid.style.width = "10px"; grid.style.height = "10px";
      grid.setAttribute("role", "presentation"); grid.setAttribute("aria-hidden", "true");
      var spiral = [0, 1, 2, 5, 8, 7, 6, 3, 4];
      for (var i = 0; i < 9; i++) {
        var dot = el("span", "ow-dot-ticker rounded-full");
        dot.style.width = "2px"; dot.style.height = "2px"; dot.style.animationDelay = (spiral[i] * (1.6 / 9)).toFixed(3) + "s";
        grid.appendChild(dot);
      }
      return grid;
    };

    var root = el("div", "fixed inset-0 z-[1000] flex overflow-y-auto bg-dls-surface transition-opacity duration-[160ms] pointer-events-auto opacity-100");
    root.id = "lw-startup-static";
    root.setAttribute("role", "status"); root.setAttribute("aria-live", "polite"); root.setAttribute("aria-busy", "true");
    var shell = el("div", "flex h-full w-full text-left");
    shell.setAttribute("data-startup-snapshot", "true"); shell.setAttribute("data-startup-static", "true"); shell.setAttribute("aria-busy", "true");
    root.appendChild(shell);
    var status = el("span", "", labels.status);
    var remember = function (workspaceId, sessionId, button, nameLine) {
      root.dataset.intentWorkspace = workspaceId;
      if (sessionId) root.dataset.intentSession = sessionId; else delete root.dataset.intentSession;
      button.classList.add("bg-sidebar-accent");
      button.setAttribute("aria-busy", "true");
      nameLine();
      var project = projects.filter(function (p) { return p.id === workspaceId; })[0];
      if (project && !sessionId) status.textContent = labels.opening.replace("{name}", project.name || labels.projectFallback);
    };
    var heading = function (text) { var h = el("h2", "flex h-8 items-center gap-1.5 px-3 text-xs text-muted-foreground"); h.appendChild(icon("size-3")); h.appendChild(document.createTextNode(text)); return h; };
    var chats = [];
    projects.forEach(function (p) { p.chats.forEach(function (c) { if (c && str(c.id) && str(c.title) && typeof c.updated === "number") chats.push({ project: p, id: c.id, title: c.title, updated: c.updated }); }); });
    var chatRow = function (chat) {
      var li = el("li");
      var button = el("button", "flex w-full min-w-0 flex-col rounded-lg px-3 py-1.5 text-start text-[13px] hover:bg-sidebar-accent");
      button.type = "button"; button.setAttribute("aria-busy", "false");
      button.appendChild(el("span", "truncate", chat.title));
      var second = el("span", "truncate text-xs text-muted-foreground", chat.project.name);
      button.appendChild(second);
      button.addEventListener("click", function () { remember(chat.project.id, chat.id, button, function () { second.textContent = labels.opensWhenReady; }); });
      li.appendChild(button);
      return li;
    };

    var nav = el("nav", "flex w-64 shrink-0 flex-col gap-3 overflow-y-auto bg-sidebar px-2 pb-4 pt-12 text-sidebar-foreground");
    nav.setAttribute("aria-label", labels.navigation);
    var pinned = snap.pinnedIds.map(function (id) { return chats.filter(function (c) { return c.id === id; })[0]; }).filter(Boolean);
    if (pinned.length) {
      var pinnedSection = el("section");
      pinnedSection.appendChild(heading(labels.pinned));
      var pinnedList = el("ul", "grid gap-0.5");
      pinned.forEach(function (c) { pinnedList.appendChild(chatRow(c)); });
      pinnedSection.appendChild(pinnedList);
      nav.appendChild(pinnedSection);
    }
    var projectSection = el("section");
    projectSection.appendChild(heading(labels.projects));
    var projectList = el("ul", "grid gap-0.5");
    projects.forEach(function (p) {
      var li = el("li");
      li.setAttribute("data-sidebar-project", p.id);
      var selected = snap.selectedProjectId === p.id;
      var button = el("button", "flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-sm hover:bg-sidebar-accent" + (selected ? " bg-sidebar-accent font-medium" : ""));
      button.type = "button"; button.setAttribute("data-sidebar", "menu-button"); button.setAttribute("aria-busy", "false");
      button.appendChild(icon("size-4"));
      var text = el("span", "min-w-0 flex-1");
      text.appendChild(el("span", "block truncate", p.name || labels.projectFallback));
      button.appendChild(text);
      button.addEventListener("click", function () {
        remember(p.id, null, button, function () {
          if (!text.children[1]) text.appendChild(el("span", "block text-xs font-normal text-muted-foreground", labels.opensWhenReady));
          button.classList.add("font-medium");
        });
      });
      li.appendChild(button);
      projectList.appendChild(li);
    });
    projectSection.appendChild(projectList);
    nav.appendChild(projectSection);
    shell.appendChild(nav);

    var main = el("main", "flex min-w-0 flex-1 flex-col gap-6 overflow-y-auto px-8 pb-8 pt-14");
    var statusBox = el("div", "flex items-center gap-3 rounded-lg border border-dls-border px-4 py-3 text-[13px] text-dls-secondary");
    statusBox.setAttribute("role", "status"); statusBox.setAttribute("aria-live", "polite");
    statusBox.appendChild(ticker());
    statusBox.appendChild(status);
    main.appendChild(statusBox);
    var recent = chats.filter(function (c) { return snap.pinnedIds.indexOf(c.id) < 0; }).sort(function (a, b) { return b.updated - a.updated; }).slice(0, 8);
    if (recent.length) {
      var recentSection = el("section", "max-w-xl");
      recentSection.appendChild(heading(labels.recent));
      var recentList = el("ul", "grid gap-0.5");
      recent.forEach(function (c) { recentList.appendChild(chatRow(c)); });
      recentSection.appendChild(recentList);
      main.appendChild(recentSection);
    }
    shell.appendChild(main);
    document.body.appendChild(root);
    requestAnimationFrame(function () { performance.mark("legalwork:startup-static"); });
  } catch (error) {
    // A damaged snapshot or storage that cannot be read: the app's own start screen follows.
  }
})();
