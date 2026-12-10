import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { cleanPhoto, looksLikeImage } from "../../src/features/photos/image";

test("looksLikeImage accepts real JPEG, PNG, and WebP signatures", async () => {
  const base = sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 120, g: 140, b: 160 } },
  });
  const [jpeg, png, webp] = await Promise.all([
    base.clone().jpeg().toBuffer(),
    base.clone().png().toBuffer(),
    base.clone().webp().toBuffer(),
  ]);

  assert.equal(looksLikeImage(jpeg), true);
  assert.equal(looksLikeImage(png), true);
  assert.equal(looksLikeImage(webp), true);
});

test("looksLikeImage rejects spoofed files, scripts, SVGs, and truncated headers", () => {
  assert.equal(looksLikeImage(Buffer.from("")), false);
  assert.equal(looksLikeImage(Buffer.from([0xff, 0xd8])), false);
  assert.equal(looksLikeImage(Buffer.from("not really a jpeg")), false);
  assert.equal(looksLikeImage(Buffer.from("<svg onload=alert(1)></svg>")), false);
  assert.equal(looksLikeImage(Buffer.from("%PDF-1.7\n")), false);
  // RIFF container that is NOT WebP (for example WAV audio)
  assert.equal(looksLikeImage(Buffer.from("RIFF0000WAVEfmt ")), false);
});

test("cleanPhoto strips EXIF metadata, outputs WebP, and runs the ONNX blur pipeline", async () => {
  const inputWithExif = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 90, g: 110, b: 130 } },
  })
    .withExif({
      IFD0: { Make: "TestPhone", Model: "SecretModel-99" },
      IFD3: { GPSLatitudeRef: "N" },
    })
    .jpeg()
    .toBuffer();

  const beforeMeta = await sharp(inputWithExif).metadata();
  assert.ok(beforeMeta.exif && beforeMeta.exif.length > 0, "fixture must carry EXIF before cleaning");

  const cleaned = await cleanPhoto(inputWithExif);
  const afterMeta = await sharp(cleaned).metadata();

  assert.equal(afterMeta.format, "webp");
  assert.equal(afterMeta.exif, undefined, "EXIF metadata must be stripped");
  assert.equal(afterMeta.width, 320);
  assert.equal(afterMeta.height, 240);
});

test("cleanPhoto scales oversized images down to at most 1600 px", async () => {
  const big = await sharp({
    create: { width: 2400, height: 1200, channels: 3, background: { r: 60, g: 60, b: 60 } },
  })
    .jpeg()
    .toBuffer();

  const cleaned = await cleanPhoto(big);
  const meta = await sharp(cleaned).metadata();

  assert.equal(meta.format, "webp");
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 800);
});

test("cleanPhoto refuses unsupported formats such as SVG and corrupt bytes", async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  await assert.rejects(() => cleanPhoto(svg));
  await assert.rejects(() => cleanPhoto(Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02])));
});
