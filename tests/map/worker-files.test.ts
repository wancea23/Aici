import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import nextConfig from "../../next.config.mjs";
import { GET as maplibre } from "../../src/app/maplibre/[...path]/route";
import { GET as altcha } from "../../src/app/altcha/[...path]/route";

const versionOf = (name: string) =>
  JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")).version as string;

// what Next puts into the code when it builds
process.env.ALTCHA_VERSION = nextConfig.env.ALTCHA_VERSION;

const workers = [
  { get: maplibre, version: versionOf("maplibre-gl"), file: "maplibre-gl-worker.mjs", from: "maplibre-gl/dist" },
  { get: maplibre, version: versionOf("maplibre-gl"), file: "maplibre-gl-shared.mjs", from: "maplibre-gl/dist" },
  { get: altcha, version: versionOf("altcha"), file: "pbkdf2.js", from: "altcha/dist/workers" },
];

const ask = (get: typeof maplibre, ...path: string[]) =>
  get(new Request("http://localhost/"), { params: Promise.resolve({ path }) });

test("the browser keeps a worker file for a year only under the version it belongs to", async () => {
  for (const { get, version, file, from } of workers) {
    const body = readFileSync(`node_modules/${from}/${file}`, "utf8");

    const current = await ask(get, version, file);
    assert.match(current.headers.get("cache-control")!, /max-age=31536000.*immutable/, file);
    assert.equal(await current.text(), body);

    // a page opened before the update, or before the version was in the address, still gets the file
    for (const path of [[file], ["0.0.1", file]]) {
      const old = await ask(get, ...path);
      assert.equal(old.headers.get("cache-control"), "no-cache", path.join("/"));
      assert.equal(await old.text(), body);
    }
  }
});

test("only the listed worker files are served", async () => {
  for (const { get, version, file } of workers) {
    for (const path of [
      [version, "package.json"],
      ["package.json"],
      [version, `../${file}`],
      ["..", "..", file],
      [version, file, "x"],
      [version, version, file],
      [file, version],
    ]) {
      assert.equal((await ask(get, ...path)).status, 404, path.join("/"));
    }
  }
});

// MapLibre only loads in a browser, so its side is read from the code.
test("the pages ask for the workers with the version in the address", () => {
  const setup = readFileSync("src/features/map/setup.ts", "utf8");
  assert.ok(setup.includes("setWorkerUrl(`/maplibre/${maplibregl.getVersion()}/maplibre-gl-worker.mjs`)"));
  const widget = readFileSync("src/ui/AltchaWidget.tsx", "utf8");
  assert.ok(widget.includes("new Worker(`/altcha/${process.env.ALTCHA_VERSION}/pbkdf2.js`)"));
  assert.equal(nextConfig.env.ALTCHA_VERSION, versionOf("altcha"));
});
