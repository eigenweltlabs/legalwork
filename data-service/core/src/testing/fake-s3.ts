import { createServer, type IncomingHttpHeaders } from "node:http";

/**
 * A small S3 stand-in for integration tests: path-style put, get, head, copy
 * and delete of whole objects, which is all storage/object-store.ts uses, whether
 * the platform calls or a signed link does (it checks no signatures, so no
 * signed size either), and a listing by prefix for tests to look into the
 * bucket. It answers like GCS
 * where providers differ (a delete of a missing object is 404), and keeps
 * every request's headers so a test can check what a strict provider sees.
 */
export async function startFakeS3(options: { deleteStatus?: (key: string) => number | "hang" | undefined | Promise<number | "hang" | undefined> } = {}): Promise<{
  url: string;
  objects: Map<string, Buffer>;
  requests: { method: string; key: string; headers: IncomingHttpHeaders }[];
  close: () => Promise<void>;
}> {
  const objects = new Map<string, Buffer>();
  const requests: { method: string; key: string; headers: IncomingHttpHeaders }[] = [];
  const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const missing = (key: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>No such object: ${xml(key)}</Message></Error>`;
  const listing = (prefix: string) => {
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const contents = keys.map((key) => `<Contents><Key>${xml(key)}</Key><Size>${objects.get(key)?.byteLength ?? 0}</Size></Contents>`);
    return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Prefix>${xml(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`;
  };

  const server = createServer(async (request, response) => {
    // "/<bucket>/<key>": the bucket is whatever the client asked for.
    const url = new URL(request.url ?? "/", "http://fake");
    const key = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
    const method = request.method ?? "GET";
    requests.push({ method, key, headers: request.headers });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));

    const deleteStatus = method === "DELETE" ? await options.deleteStatus?.(key) : undefined;
    if (deleteStatus === "hang") return;
    if (deleteStatus !== undefined) {
      response.writeHead(deleteStatus, { "Content-Type": "application/xml" })
        .end("<Error><Code>AccessDenied</Code><Message>Synthetic deletion failure</Message></Error>");
      return;
    }

    if (method === "GET" && key === "") {
      response.writeHead(200, { "Content-Type": "application/xml" }).end(listing(url.searchParams.get("prefix") ?? ""));
      return;
    }
    const copySource = request.headers["x-amz-copy-source"];
    if (method === "PUT" && typeof copySource === "string") {
      // "<bucket>/<key>", possibly with a leading slash.
      const source = objects.get(decodeURIComponent(copySource).replace(/^\//, "").split("/").slice(1).join("/"));
      if (source === undefined) {
        response.writeHead(404, { "Content-Type": "application/xml" }).end(missing(copySource));
        return;
      }
      objects.set(key, source);
      response
        .writeHead(200, { "Content-Type": "application/xml" })
        .end(`<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"fake"</ETag><LastModified>${new Date().toISOString()}</LastModified></CopyObjectResult>`);
      return;
    }
    if (method === "PUT") {
      objects.set(key, Buffer.concat(chunks));
      response.writeHead(200, { ETag: '"fake"' }).end();
      return;
    }
    const stored = objects.get(key);
    if (stored === undefined) {
      response.writeHead(404, { "Content-Type": "application/xml" }).end(method === "HEAD" ? undefined : missing(key));
      return;
    }
    if (method === "HEAD") {
      response.writeHead(200, { "Content-Length": stored.byteLength }).end();
      return;
    }
    if (method === "GET") {
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": stored.byteLength }).end(stored);
      return;
    }
    if (method === "DELETE") {
      objects.delete(key);
      response.writeHead(204).end();
      return;
    }
    response.writeHead(405).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fake S3 has no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    objects,
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
