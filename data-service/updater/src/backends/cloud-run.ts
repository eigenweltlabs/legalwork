// The data service on Google Cloud Run: the updater, a Cloud Run job its own
// scheduler runs, deploys a new revision with the new image through the Cloud Run
// Admin API, as its service account (roles/run.developer on that one service, and
// roles/iam.serviceAccountUser on the service's account). Cloud Run sends traffic to
// a revision only once it is ready; one that serves the wrong version is taken out
// by sending all traffic back to the previous revision.
import { z } from "zod";
import type { Backend } from "./backend";

type Fetch = typeof fetch;

// Only the fields used here; the service's template goes back as it came.
const TokenSchema = z.object({ access_token: z.string() });
const OperationSchema = z.object({
  name: z.string().optional(),
  done: z.boolean().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});
type Operation = z.infer<typeof OperationSchema>;
const ServiceSchema = z.object({
  latestReadyRevision: z.string().optional(),
  latestCreatedRevision: z.string().optional(),
  trafficStatuses: z.array(z.object({ revision: z.string().optional(), percent: z.number().optional() })).optional(),
  template: z.looseObject({ containers: z.array(z.looseObject({ image: z.string().optional() })).min(1), revision: z.string().optional() }),
});
/** The revision that served before the swap, to send traffic back to. */
export type CloudRunHandle = { previousRevision: string | null };

const API = "https://run.googleapis.com/v2";

export class CloudRunBackend implements Backend<CloudRunHandle> {
  constructor(
    /** projects/<project>/locations/<region>/services/<service> */
    private readonly service: string,
    private readonly fetcher: Fetch = fetch,
    private readonly sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  private async token(): Promise<string> {
    const response = await this.fetcher("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
      headers: { "Metadata-Flavor": "Google" },
    });
    if (!response.ok) throw new Error(`no service account token (${response.status})`);
    return TokenSchema.parse(await response.json()).access_token;
  }

  private async call(method: string, url: string, body?: unknown): Promise<unknown> {
    const response = await this.fetcher(url, {
      method,
      headers: { Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Cloud Run ${method}: ${response.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  private async readService(): Promise<z.infer<typeof ServiceSchema>> {
    return ServiceSchema.parse(await this.call("GET", `${API}/${this.service}`));
  }

  /** Waits for a long-running operation; its error, if it failed. */
  private async settle(started: unknown): Promise<void> {
    let current: Operation = OperationSchema.parse(started);
    for (let attempt = 0; !current.done && attempt < 180; attempt++) {
      await this.sleep(5_000);
      current = OperationSchema.parse(await this.call("GET", `${API}/${current.name}`));
    }
    if (!current.done) throw new Error("Cloud Run did not finish the deployment in 15 minutes");
    if (current.error) throw new Error(`Cloud Run: ${current.error.message ?? "the deployment failed"}`);
  }

  /** Cloud Run pulls the image itself. */
  async prepare(): Promise<void> {}

  async swap(image: string): Promise<CloudRunHandle> {
    const service = await this.readService();
    // The revision that serves now; after an earlier rollback that is not the latest ready one.
    const serving = (service.trafficStatuses ?? [])
      .filter((status) => status.revision && (status.percent ?? 0) > 0)
      .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))[0]?.revision;
    const handle = { previousRevision: serving ?? service.latestReadyRevision ?? null };
    const [first, ...others] = service.template.containers;
    const { revision: _revision, ...kept } = service.template;
    const template = { ...kept, containers: [{ ...first, image }, ...others] };
    try {
      await this.settle(await this.call("PATCH", `${API}/${this.service}?updateMask=template,traffic`, {
        template,
        traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }],
      }));
    } catch (error) {
      // Whatever got ready of it, the previous revision serves again.
      await this.rollBack(handle).catch(() => undefined);
      throw error;
    }
    return handle;
  }

  async alive(): Promise<boolean> {
    const service = await this.readService();
    return service.latestReadyRevision === service.latestCreatedRevision;
  }

  async finish(): Promise<void> {}

  async rollBack(handle: CloudRunHandle): Promise<void> {
    const { previousRevision } = handle;
    if (!previousRevision) return;
    const service = await this.readService();
    await this.settle(await this.call("PATCH", `${API}/${this.service}?updateMask=template,traffic`, {
      template: service.template,
      traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: previousRevision.split("/").pop(), percent: 100 }],
    }));
  }
}
