import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// A "use client" file and all it imports is sent to every phone. Three provider names imported from
// a file that also uses node:crypto once added a 451 KB copy of that library to the profile page.
const read = (file: string) => readFileSync(file, "utf8");

// The files of ours a file needs in the browser. "import type" lines disappear in the build.
function imports(code: string) {
  const lines = code.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?"([^"]+)"/gm);
  return [...lines].map((m) => m[1]);
}

const pathOf = (name: string) =>
  [".ts", ".tsx"].map((ext) => join("src", name.slice(2) + ext)).find((file) => existsSync(file));

test("nothing a client component imports uses Node or a server file", () => {
  const clients = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join("src", f))
    .filter((f) => /^\s*["']use client["']/.test(read(f)));
  assert.ok(clients.length > 10);

  const wrong: string[] = [];
  for (const client of clients) {
    const seen = new Set<string>();
    const visit = (file: string, way: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const name of imports(read(file))) {
        if (name === "server-only" || name.startsWith("node:")) wrong.push(`${way} -> ${name}`);
        const next = name.startsWith("@/") && pathOf(name);
        if (next) visit(next, `${way} -> ${next}`);
      }
    };
    visit(client, client);
  }
  assert.deepEqual(wrong, []);
});
