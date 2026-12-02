import { describe, expect, it } from "vitest";
import { readLimitedForm } from "./request.ts";

async function upload(bytes: number, headers: Record<string, string> = {}): Promise<Request> {
  const form = new FormData();
  form.append("files", new File([new Uint8Array(bytes)], "scan.pdf"));
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  let offset = 0;
  // Streamed in chunks and without a Content-Length, as a chunked upload arrives.
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= body.length) return controller.close();
      controller.enqueue(body.subarray(offset, offset + 4_096));
      offset += 4_096;
    },
  });
  return new Request("https://data.firm.test/api/intake/tasks/x/attachments", {
    method: "POST",
    headers: { "content-type": encoded.headers.get("content-type") ?? "", ...headers },
    body: stream,
    duplex: "half",
  } as RequestInit);
}

describe("readLimitedForm", () => {
  it("reads an upload within the limit", async () => {
    const form = await readLimitedForm(await upload(1_000), 10_000);
    expect((form.get("files") as File).size).toBe(1_000);
  });

  it("refuses an upload past the limit while it streams, without a Content-Length", async () => {
    await expect(readLimitedForm(await upload(50_000), 10_000)).rejects.toMatchObject({ status: 413, code: "too_large" });
  });

  it("refuses at once what its Content-Length says is too large", async () => {
    await expect(readLimitedForm(await upload(10, { "content-length": "20000" }), 10_000)).rejects.toMatchObject({ status: 413 });
  });
});
