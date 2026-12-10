import { request } from "../bridge";
import type { WebRequest, WebResponse } from "../types";
import { AppError } from "./errors";

/** Stands for the value of the app's secret `name` in a request: LegalWork's server puts the value in when it sends it. */
export function secret(name: string): string {
  return `{{secrets.${String(name)}}}`;
}

/** Requests to other services, sent by LegalWork with the app's secrets put in. */
export const web = {
  async fetch(url: string, init: WebRequest = {}): Promise<WebResponse> {
    const answer = await request("web.fetch", { url: String(url), method: init.method ?? "GET", headers: { ...init.headers }, body: init.body ?? null });
    return {
      ...answer,
      ok: answer.status >= 200 && answer.status < 300,
      json<T = unknown>(): T {
        try {
          return JSON.parse(answer.body);
        } catch {
          throw new AppError("invalid", `The answer of ${url} is not JSON.`);
        }
      },
    };
  },
};
