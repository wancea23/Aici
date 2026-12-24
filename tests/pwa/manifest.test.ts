import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import sharp from "sharp";
import manifest from "../../src/app/manifest";

const app = manifest();

test("the manifest has what a browser needs to install the app", () => {
  assert.ok(app.name);
  // Longer names get cut under the icon on the home screen.
  assert.ok(app.short_name && app.short_name.length <= 12);
  assert.equal(app.start_url, "/");
  assert.equal(app.scope, "/");
  assert.equal(app.display, "standalone");
  const usual = app.icons?.filter((icon) => icon.purpose === "any").map((icon) => icon.sizes);
  assert.deepEqual(usual, ["192x192", "512x512"]);
  assert.ok(app.icons?.some((icon) => icon.purpose === "maskable"));
});

test("every icon exists and has the size the manifest promises", async () => {
  for (const icon of app.icons ?? []) {
    const { format, width, height } = await sharp(`public${icon.src}`).metadata();
    assert.equal(format, "png", icon.src);
    assert.equal(`${width}x${height}`, icon.sizes, icon.src);
  }
});

test("the maskable icon and the iOS one have no transparent corners", async () => {
  for (const file of ["public/icons/icon-maskable-512.png", "src/app/apple-icon.png"]) {
    assert.ok((await sharp(file).stats()).isOpaque, file);
  }
});

test("every shortcut opens a page that exists", () => {
  for (const { url } of app.shortcuts ?? []) {
    assert.ok(existsSync(`src/app/(citizen)${url === "/" ? "" : url}/page.tsx`), url);
  }
});
