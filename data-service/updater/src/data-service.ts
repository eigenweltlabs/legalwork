// The data service's updater API (data-service/self-hosted, src/updates/updater-api.ts): which release to
// run, and where to report what the updater did. Inside the firm's network, with the
// token the two share; the updater never talks to Eigenwelt.
import { SignedDataServiceReleaseSchema, type DataUpdaterStatus } from "@teameigenweltlabs/data-service-core/contract";
import { z } from "zod";

const TargetSchema = z.object({
  running: z.string(),
  target: SignedDataServiceReleaseSchema.nullable(),
  /** The newest release: its signed oldest supported version bounds what a target may be. */
  latest: SignedDataServiceReleaseSchema.nullable().optional(),
  /** The floor this updater reported last, as the firm's data service kept it. */
  floor: z.string().nullable().optional(),
});
export type Target = z.infer<typeof TargetSchema>;

/** The data service's updater endpoints, with the token shared with it. */
export class DataService {
  constructor(private readonly url: string, private readonly token: string) {}
  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.url.replace(/\/$/, "")}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
  }
  async target(): Promise<Target> {
    const response = await this.call("/updater/target");
    if (!response.ok) throw new Error(`the data service answered ${response.status} for /updater/target`);
    return TargetSchema.parse(await response.json());
  }
  async report(status: Omit<DataUpdaterStatus, "at">): Promise<void> {
    const response = await this.call("/updater/status", { method: "POST", body: JSON.stringify({ ...status, at: new Date().toISOString() }) });
    if (!response.ok) throw Object.assign(new Error(`the data service answered ${response.status} for /updater/status`), { status: response.status });
  }
}
