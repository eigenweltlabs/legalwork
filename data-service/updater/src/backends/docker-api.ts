// The Docker Engine API over its socket: the one right the updater needs on a Docker host.
import { request } from "node:http";

export type Json = Record<string, any>;

export class DockerApi {
  constructor(private readonly socketPath = "/var/run/docker.sock") {}
  call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request({ socketPath: this.socketPath, path: `/v1.43${path}`, method,
        headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.setTimeout(30 * 60_000, () => req.destroy(new Error("the Docker API did not answer")));
      if (payload) req.write(payload);
      req.end();
    });
  }
  async json(method: string, path: string, body?: unknown): Promise<Json> {
    const { status, text } = await this.call(method, path, body);
    if (status >= 300) throw new Error(`Docker ${method} ${path.split("?")[0]}: ${status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }
}
