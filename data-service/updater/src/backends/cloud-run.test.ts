import { describe, expect, it } from "vitest";
import { CloudRunBackend } from "./cloud-run";

const SERVICE = "projects/firm/locations/europe-west3/services/legalwork-data";
const IMAGE = "europe-docker.pkg.dev/firm/ghcr/eigenweltlabs/legalwork-data@sha256:" + "2".repeat(64);

/** The Cloud Run Admin API as far as the updater uses it, with the metadata server's token. */
function fakeCloudRun(options: { deployFails?: boolean } = {}) {
  const service = {
    template: { revision: "legalwork-data-00001", containers: [{ image: "old@sha256:" + "1".repeat(64), env: [{ name: "DATA_SERVICE_UPDATER_TOKEN", valueSource: {} }] }] },
    latestReadyRevision: `${SERVICE}/revisions/legalwork-data-00001`,
    latestCreatedRevision: `${SERVICE}/revisions/legalwork-data-00001`,
    traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }] as any[],
    trafficStatuses: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", revision: "legalwork-data-00001", percent: 100 }] as any[],
  };
  const patches: any[] = [];
  let polls = 0;
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (url.startsWith("http://metadata.google.internal/")) return json({ access_token: "token" });
    if (new Headers(init?.headers).get("authorization") !== "Bearer token") return new Response("{}", { status: 401 });
    if (url === `https://run.googleapis.com/v2/${SERVICE}` && (init?.method ?? "GET") === "GET") return json(service);
    if (url === `https://run.googleapis.com/v2/${SERVICE}?updateMask=template,traffic` && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      patches.push(body);
      if (body.template.containers[0].image !== service.template.containers[0].image) {
        service.latestCreatedRevision = `${SERVICE}/revisions/legalwork-data-0000${patches.length + 1}`;
        if (!options.deployFails) service.latestReadyRevision = service.latestCreatedRevision;
      }
      service.template = body.template;
      service.traffic = body.traffic;
      // As Cloud Run reports it: the revision each target resolves to.
      service.trafficStatuses = body.traffic.map((target: any) => ({ ...target,
        revision: target.revision ?? service.latestReadyRevision.split("/").pop() }));
      return json({ name: `${SERVICE}/operations/op-${patches.length}`, done: false });
    }
    if (url.startsWith(`https://run.googleapis.com/v2/${SERVICE}/operations/`)) {
      polls += 1;
      return json(polls % 2 === 0
        ? { done: true, ...(options.deployFails && patches.length === 1 ? { error: { message: "The revision failed its startup probe" } } : {}) }
        : { name: url.slice("https://run.googleapis.com/v2/".length), done: false });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { service, patches, backend: new CloudRunBackend(SERVICE, fetcher, async () => undefined) };
}

describe("the data service on Cloud Run", () => {
  it("deploys the new image as a new revision with all traffic, keeping the rest of the template", async () => {
    const run = fakeCloudRun();
    const handle = await run.backend.swap(IMAGE);
    expect(run.patches).toEqual([{
      template: { containers: [{ image: IMAGE, env: [{ name: "DATA_SERVICE_UPDATER_TOKEN", valueSource: {} }] }] },
      traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }],
    }]);
    expect(handle).toEqual({ previousRevision: "legalwork-data-00001" });
    expect(await run.backend.alive()).toBe(true);
  });

  it("sends all traffic back to the previous revision", async () => {
    const run = fakeCloudRun();
    const handle = await run.backend.swap(IMAGE);
    await run.backend.rollBack(handle);
    expect(run.patches[1].traffic).toEqual([{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "legalwork-data-00001", percent: 100 }]);
  });

  it("goes back to the revision that served, also after an earlier rollback", async () => {
    const run = fakeCloudRun();
    await run.backend.rollBack(await run.backend.swap(IMAGE));
    // Revision 2 is still the latest ready one, but revision 1 serves.
    const again = await run.backend.swap(IMAGE.replace(/2+$/, "3".repeat(64)));
    expect(again).toEqual({ previousRevision: "legalwork-data-00001" });
  });

  it("fails the swap when the revision never gets ready, and sends traffic back", async () => {
    const run = fakeCloudRun({ deployFails: true });
    await expect(run.backend.swap(IMAGE)).rejects.toThrow("The revision failed its startup probe");
    expect(run.patches.at(-1).traffic).toEqual([{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: "legalwork-data-00001", percent: 100 }]);
  });
});
