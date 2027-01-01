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
  const code = new Map(
    readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => [f, readFileSync(join("src", f), "utf8")])
  );
  // One way to import MapLibre, so "new maplibregl.Map(" is the only way to make a map. The css and
  // the folder in node_modules have other names, or no import in front.
  const anyImport = /(?:from|import|require)\s*\(?\s*["'`]maplibre-gl["'`]/g;
  const usual = 'import * as maplibregl from "maplibre-gl"';
  for (const [f, text] of code) {
    assert.equal([...text.matchAll(anyImport)].length, text.split(usual).length - 1, `${f} imports MapLibre another way`);
  }

  const makers = [...code].filter(([, text]) => /new\s+maplibregl\s*\.\s*Map\b/.test(text));
  assert.deepEqual(makers.map(([f]) => f), [join("features", "map", "setup.ts")]);
  const setup = makers[0][1];
  assert.equal(setup.split("new maplibregl.Map(").length - 1, 1);
  assert.ok(setup.includes("mapOrNull(() => new maplibregl.Map("), "setup.ts makes the map without mapOrNull");
  // Waiting for the streets of another site would leave the map without our pins when that site is down.
  assert.ok(setup.includes("style: emptyStyle"), "the map must not wait for openfreemap.org");
  for (const [f, text] of code) assert.doesNotMatch(text, /\.(on|once)\("load"/, `${f} waits for the streets`);
});
