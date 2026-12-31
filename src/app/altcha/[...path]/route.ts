import { readFile } from "node:fs/promises";
import path from "node:path";

// ALTCHA's proof of work runs in a worker. The external build (see ui/AltchaWidget.tsx) doesn't
// inline it as a blob URL, so the Content-Security-Policy can keep workers to our own origin, and
// the worker file is served from here, like the MapLibre one in src/app/maplibre.
const files = new Set(["pbkdf2.js"]);
const dir = path.join(process.cwd(), "node_modules", "altcha", "dist", "workers");

// /altcha/<version>/<file>, with the same cache rules as src/app/maplibre. The version is put in
// at build time by next.config.mjs, because ALTCHA doesn't tell it in the browser.
export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const parts = (await params).path;
  const file = parts.at(-1) ?? "";
  // Only these names, the request never picks a path.
  if (parts.length > 2 || !files.has(file)) {
    return new Response("Not found", { status: 404 });
  }

  const body = await readFile(path.join(dir, file));
  const current = parts.length === 2 && parts[0] === process.env.ALTCHA_VERSION;
  return new Response(body, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": current ? "public, max-age=31536000, s-maxage=31536000, immutable" : "no-cache",
    },
  });
}
