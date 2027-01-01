// The biggest honest body is a note of 1000 characters or an ALTCHA answer of 4 KB.
const MAX_JSON_BYTES = 32 * 1024;

// Instead of req.json(), which reads and parses any size: a few bodies of 10 MB kept the whole
// server busy for seconds. Too big, broken or missing gives null.
export async function readJson(req: Request): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    // Node can loop over a body, only the browser types used here don't say so.
    for await (const part of req.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.byteLength;
      if (size > MAX_JSON_BYTES) return null;
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString());
  } catch {
    return null;
  }
}
