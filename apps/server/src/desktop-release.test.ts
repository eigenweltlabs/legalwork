import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readDesktopReleaseChannels } from "./desktop-release.js";
import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

const channels = { stable: { "win32-x64": { version: "0.3.24", kind: "stable", tag: "v0.3.24", releaseId: 7, manifest: "latest.yml", feedUrl: "https://github.com/eigenweltlabs/legalwork/releases/download/v0.3.24" } }, prerelease: {}, alpha: {} };

async function fixture(answer: () => Response, signedIn = true) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-desktop-release-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config: ServerConfig = {
    configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "owner", hostToken: "host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces: [], authorizedRoots: [root],
    readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const requests: string[] = [];
  const platform = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/desktop/state") return new Response(null, { status: 404 });
    requests.push(`${url.search} ${request.headers.get("authorization")}`);
    return answer();
  } });
  cleanups.push(() => platform.stop(true));
  const previousURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  cleanups.push(() => {
    if (previousURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
    else process.env.EIGENWELT_PLATFORM_URL = previousURL;
  });
  if (signedIn) {
    await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "platform-access", accessTokenExpiresAt: Date.now() + 3600_000,
      account: { userId: "user-test", userName: null, userEmail: "test@example.com", orgId: "org-test", orgName: "Test organisation" } });
  }
  return { config, requests };
}

test("the release part of the desktop state is read with the account's token", async () => {
  const { config, requests } = await fixture(() => Response.json({ schemaVersion: 1, revision: "s1", parts: { release: { status: 200, revision: "r", data: { repository: "eigenweltlabs/legalwork", channels } } } }));
  expect(await readDesktopReleaseChannels(config)).toEqual(channels);
  expect(requests).toEqual(["?parts=release Bearer platform-access"]);
});

test("anything but a usable release part leaves the GitHub check in charge", async () => {
  for (const answer of [
    () => Response.json({ code: "state_unknown_part" }, { status: 400 }),
    () => Response.json({ parts: { release: { status: 503, data: { code: "release_metadata_unavailable" } } } }),
    () => Response.json({ parts: {} }),
    () => new Response("not json"),
  ]) {
    const { config } = await fixture(answer);
    expect(await readDesktopReleaseChannels(config)).toBeNull();
  }
  const { config, requests } = await fixture(() => Response.json({}), false);
  expect(await readDesktopReleaseChannels(config)).toBeNull();
  expect(requests).toEqual([]);
});
