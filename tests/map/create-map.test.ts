import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mapOrNull } from "../../src/features/map/map-or-null";

test("a map that cannot be made is null, not an error", (t) => {
  const log = t.mock.method(console, "error", () => {});
  const refuse = () => {
    throw new Error("WebGL2 is required to display this map");
  };
  assert.equal(mapOrNull(refuse), null);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(mapOrNull(() => "map"), "map");
});

// A map made any other way would throw in a browser without WebGL2 and take its whole page down.
test("every map is made through mapOrNull", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f));
  const library = files
    .map((f) => ({ f, code: readFileSync(join("src", f), "utf8") }))
    .filter(({ code }) => code.includes('from "maplibre-gl"'));
  for (const { f, code } of library) {
    assert.ok(code.includes('import * as maplibregl from "maplibre-gl"'), `${f} imports MapLibre like the others`);
    const made = code.split("new maplibregl.Map(").length - 1;
    const safe = code.split("mapOrNull(() => new maplibregl.Map(").length - 1;
    assert.equal(made, safe, `${f} makes a map that can take the page down`);
  }
  assert.ok(library.some(({ code }) => code.includes("mapOrNull(() => new maplibregl.Map(")));
});
