export class HubRequestBodyError extends Error {
  constructor(
    public readonly status: 400 | 413,
    message: string,
  ) {
    super(message);
    this.name = "HubRequestBodyError";
  }
}

/** Read the original bytes without buffering an unbounded request body. */
export async function readLimitedBody(req: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const bytes = Number(declared);
    if (Number.isFinite(bytes) && bytes > maxBytes) {
      throw new HubRequestBodyError(413, "request body too large");
    }
  }

  if (!req.body) throw new HubRequestBodyError(400, "request body required");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HubRequestBodyError(413, "request body too large");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HubRequestBodyError(400, "request body is not UTF-8");
  }
}

export function decodeJsonBody(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HubRequestBodyError(400, "invalid JSON body");
  }
}

/** Read JSON without first buffering an unbounded request body. */
export async function readLimitedJson(req: Request, maxBytes: number): Promise<unknown> {
  return decodeJsonBody(await readLimitedBody(req, maxBytes));
}

/** Read a body as UTF-8 text without first buffering an unbounded request body. */
export async function readLimitedText(req: Request, maxBytes: number): Promise<string> {
  return decodeText(await readLimitedBody(req, maxBytes));
}
