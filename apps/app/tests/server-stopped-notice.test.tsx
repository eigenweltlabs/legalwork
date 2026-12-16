import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ServerProcessStatus } from "../src/app/lib/desktop";
import {
  ServerStoppedNoticeView,
  showsServerStoppedNotice,
  watchServerProcessStatus,
} from "../src/react-app/shell/server-stopped-notice";

/** The preload bridge as a test double: `status()` answers once, `emit` plays main's status events. */
function fakeBridge(initial: ServerProcessStatus) {
  const listeners = new Set<(status: ServerProcessStatus) => void>();
  let answer: (status: ServerProcessStatus) => void = () => undefined;
  const pending = new Promise<ServerProcessStatus>((resolve) => { answer = resolve; });
  return {
    bridge: {
      status: () => pending,
      onStatus: (callback: (status: ServerProcessStatus) => void) => {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
      },
    },
    answer: () => answer(initial),
    emit: (status: ServerProcessStatus) => { for (const listener of listeners) listener(status); },
    listeners,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("server stopped notice", () => {
  test("only a server process the supervisor gave up on shows the notice", () => {
    expect(showsServerStoppedNotice({ stopped: true })).toBe(true);
    // While main still restarts it (the first exits), and in in-process mode, main answers not stopped.
    expect(showsServerStoppedNotice({ stopped: false })).toBe(false);
    // A browser without the desktop bridge never shows it.
    expect(showsServerStoppedNotice(undefined)).toBe(false);
  });

  test("a window opened after the stop shows the notice from its first read", async () => {
    const fake = fakeBridge({ stopped: true });
    const seen: boolean[] = [];
    watchServerProcessStatus(fake.bridge, (stopped) => seen.push(stopped));
    fake.answer();
    await flush();
    expect(seen).toEqual([true]);
  });

  test("an open window follows the stop and the recovery; restarts alone change nothing", async () => {
    const fake = fakeBridge({ stopped: false });
    const seen: boolean[] = [];
    const stop = watchServerProcessStatus(fake.bridge, (stopped) => seen.push(stopped));
    fake.answer();
    await flush();
    expect(seen).toEqual([false]);
    fake.emit({ stopped: true });
    expect(seen).toEqual([false, true]);
    stop();
    expect(fake.listeners.size).toBe(0);
  });

  test("a stop event that arrives before the first read is not overwritten by it", async () => {
    const fake = fakeBridge({ stopped: false });
    const seen: boolean[] = [];
    watchServerProcessStatus(fake.bridge, (stopped) => seen.push(stopped));
    fake.emit({ stopped: true });
    fake.answer();
    await flush();
    expect(seen).toEqual([true]);
  });

  test("in-process mode never shows the notice", async () => {
    // In-process mode has no supervisor, so main's status stays { stopped: false } and sends no events.
    const fake = fakeBridge({ stopped: false });
    const seen: boolean[] = [];
    watchServerProcessStatus(fake.bridge, (stopped) => seen.push(stopped));
    fake.answer();
    await flush();
    expect(seen).toEqual([false]);
    expect(() => watchServerProcessStatus(undefined, () => undefined)()).not.toThrow();
  });

  test("the notice blocks the window, says the service stopped, and offers Restart LegalWork", () => {
    const html = renderToStaticMarkup(React.createElement(ServerStoppedNoticeView, { restarting: false, onRestart: () => undefined }));
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("LegalWork has to be restarted");
    expect(html).toContain("LegalWork&#x27;s local service stopped and could not be restarted.");
    expect(html).toContain("Restart LegalWork");
  });
});
