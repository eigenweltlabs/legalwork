import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { OpenUIView } from "@legalwork/openui";
import { ViewPreviewSchema, WikiViewSnapshotsSchema } from "@legalwork/types/views";

// SSR alone cannot verify a dashboard migration. The renderer resolves Query
// bindings and attaches the host's source and board handlers only after mount.
const dom = new Window({ url: "http://localhost" });
for (const [key, value] of Object.entries({
  window: dom, document: dom.document, localStorage: dom.localStorage, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Element: dom.Element,
  Node: dom.Node, Event: dom.Event, MutationObserver: dom.MutationObserver, ResizeObserver: dom.ResizeObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom), requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

test("only opening a writable saved tab attempts migration, once, and a conflict refetches the edit", async () => {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { SavedView } = await import("../src/react-app/domains/views/view-renderer");
  const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
  const owner = { kind: "workspace", id: "p" } satisfies import("@legalwork/types/views").ViewOwner;
  const reference = { owner, viewId: crypto.randomUUID() };
  const original = { version: 1, title: "Work", mode: "report", catalog: "legalwork-1", queries: {}, updatedAt: 123,
    program: 'page = @Text("Original")', owner, id: reference.viewId, revision: "r1" };
  let file = original, status = 403;
  const migrations: unknown[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/workspace/p/ui-views/" + original.id + "/migrate") {
      migrations.push(await request.json());
      if (status === 409) file = { ...original, revision: "changed", program: 'page = Text("Concurrent edit")' };
      if (status !== 200) return Response.json({ code: "unavailable", message: "Unavailable" }, { status });
      file = { ...original, revision: "r2", program: '# legalwork-openui:1\nroot = page\npage = Text("Original")' };
    }
    return Response.json(file);
  } });
  const client = createLegalworkServerClient({ baseUrl: server.url.origin, token: "client", hostToken: "host" });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const element = document.createElement("main");
  document.body.append(element);
  const root = createRoot(element);
  async function show(key: string, text = "Original") {
    await act(async () => root.render(<QueryClientProvider client={cache}>
      <SavedView key={key} client={client} reference={reference} inline={key === "inline"} readOnly={key === "history"} />
    </QueryClientProvider>));
    for (let i = 0; i < 80 && (cache.isFetching() || !element.querySelector(".lw-openui")?.textContent?.includes(text)); i++)
      await act(async () => { await Bun.sleep(10); });
    expect(element.querySelector(".lw-openui")?.textContent).toContain(text);
    expect(element.querySelector('[role="alert"]')).toBeNull();
  }
  try {
    await show("history");
    await show("inline");
    expect(migrations).toEqual([]);
    await show("denied");
    await act(async () => { await cache.refetchQueries({ queryKey: ["ui-view"] }); });
    expect(migrations).toEqual([{ baseRevision: "r1" }]);
    status = 409;
    await show("race", "Concurrent edit");
    expect(migrations).toHaveLength(2);
    status = 200;
    file = original;
    await show("retry");
    expect(file.revision).toBe("r2");
    await show("reopen");
    expect(migrations).toHaveLength(3);
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    element.remove();
    server.stop(true);
  }
});

const owner = { kind: "wiki", id: "firm" };
const input = {
  version: 1, title: "Work", mode: "dashboard", catalog: "legalwork-1",
  program: `work = Query("wiki_query", {name:"records"}, {rows:[], total:0})
summary = Query("data", {name:"totals"})
page = Stack([QueryMetric("Fees",summary.rows,"amount","EUR"), Table(work.rows,[{field:"title",label:"Matter"}]),
  Board(work.rows,"properties.stage","title",[],["Draft","Filed"])])`,
  queries: { records: { fields: ["title", "properties.stage"] } },
  datasets: {
    records: { rows: [{ title: "Archived review", path: "Review.md", "properties.stage": "Draft" }], total: 1, revision: "r1", asOf: 10, truncated: false },
    totals: { rows: [{ amount: 1250 }], total: 1, revision: "r2", asOf: 10, truncated: false },
  },
};

test("0.4.1 chat previews, historical embeds and live dashboards resolve both Query spellings", async () => {
  const preview = ViewPreviewSchema.parse({ status: "preview", owner, input });
  const history = WikiViewSnapshotsSchema.parse({ snapshot: { ...input, queries: {} } }).snapshot;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const opened: unknown[] = [], moved: unknown[] = [], errors: string[] = [];
  try {
    for (const [key, view] of Object.entries({ chat: preview.input, history, live: preview.input })) {
      const live = key === "live", requests: string[] = [];
      const query = async (name: string) => {
        requests.push(name);
        const dataset = view.datasets?.[name];
        if (!dataset) throw new Error("Missing binding");
        return { ...dataset, rows: dataset.rows.map(row => ({ ...row, __viewSourceOwner: owner, __viewBinding: name,
          ...(live && name === "records" ? { title: "Current review" } : {}) })) };
      };
      const boardActions = live ? { canMove: () => true, move: async (...args: unknown[]) => { moved.push(args); } } : undefined;
      await act(async () => root.render(<OpenUIView key={key} program={view.program} locale="en" query={query}
        openSource={(...args) => opened.push(args)} boardActions={boardActions} onError={message => errors.push(message)} />));
      expect(errors.filter(Boolean)).toEqual([]);
      expect(requests.sort()).toEqual(["records", "totals"]);
      expect(container.textContent).toContain(live ? "Current review" : "Archived review");
      expect(container.textContent).toContain("€1,250.00");
      container.querySelector<HTMLButtonElement>(".lw-view-table button.lw-view-source")?.click();
      expect(opened.at(-1)).toEqual(["Review.md", owner, "records"]);
      const select = container.querySelector("select");
      if (!live) expect(select).toBeNull();
      else {
        if (!select) throw new Error("Missing stage control");
        select.value = "Filed";
        await act(async () => { select.dispatchEvent(new Event("change", { bubbles: true })); });
      }
    }
    expect(opened).toHaveLength(3);
    expect(moved).toEqual([[expect.objectContaining({ path: "Review.md", __viewBinding: "records" }), "properties.stage", "Filed"]]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a streamed legacy program can finish with an explicit entry and a 1.x conditional", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const errors: string[] = [];
  async function render(program: string, streaming = false) {
    await act(async () => root.render(<OpenUIView program={program} streaming={streaming}
      onError={message => { if (message) errors.push(message); }} />));
  }
  try {
    await render('page = @Text("Typing @Text(', true);
    expect(container.textContent).toContain("Typing @Text(");
    await render('page = @Text("Typing @Text()")\nroot = Text("Finished")');
    expect(container.textContent).toContain("Finished");
    expect(container.textContent).not.toContain("Typing");
    await render('$show = true\nroot = $show ? Text("Current") : Text("Former")');
    expect(container.textContent).toContain("Current");
    expect(container.textContent).not.toContain("Former");
    expect(errors).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
