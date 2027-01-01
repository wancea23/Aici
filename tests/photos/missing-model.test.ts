import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

test("a blur model that does not load is the server's fault, and the photo never goes through unblurred", async () => {
  // The models are read from the folder the server was started in. Here it is an empty one.
  process.chdir(mkdtempSync(path.join(tmpdir(), "aici-")));
  const { cleanPhoto, InvalidPhoto } = await import("../../src/features/photos/image");

  const photo = await sharp({ create: { width: 640, height: 480, channels: 3, background: "#667788" } }).jpeg().toBuffer();
  await assert.rejects(() => cleanPhoto(photo), (err) => !(err instanceof InvalidPhoto));
  await assert.rejects(() => cleanPhoto(Buffer.from([0xff, 0xd8, 0xff, 0x00])), InvalidPhoto);
});
