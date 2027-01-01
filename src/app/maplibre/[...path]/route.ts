import { readFile } from "node:fs/promises";
import path from "node:path";
import { version } from "maplibre-gl/package.json";

// MapLibre starts its worker from a URL and the worker imports the shared file
// next to it. The bundler can't rewrite that, so both files are served from here.
const files = new Set(["maplibre-gl-worker.mjs", "maplibre-gl-shared.mjs"]);
const dir = path.join(process.cwd(), "node_modules", "maplibre-gl", "dist");

// /maplibre/<version>/<file>. The version in the address is what makes the long cache safe: a new
// MapLibre asks for a new address, instead of running with the old worker the browser still has.
// Vercel's cache keeps the file too (s-maxage), so most visitors don't start a server function.
// Pages opened before the version was in the address (/maplibre/<file>) still get the file, but
// nobody keeps it, and the same goes for any other version.
export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const parts = (await params).path;
  const file = parts.at(-1) ?? "";
  // Only these two names, the request never picks a path.
  if (parts.length > 2 || !files.has(file)) {
    return new Response("Not found", { status: 404 });
  }

  const body = await readFile(path.join(dir, file));
  const current = parts.length === 2 && parts[0] === version;
  return new Response(body, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": current ? "public, max-age=31536000, s-maxage=31536000, immutable" : "no-cache",
    },
  });
}
