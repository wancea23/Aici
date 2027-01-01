import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { cleanPhoto, decodedBytes, InvalidPhoto } from "../../src/features/photos/image";
import { createQueue, QueueFull } from "../../src/features/photos/queue";
import { MAX_UPLOAD_BYTES } from "../../src/features/photos/upload-limits";

const rgb = { channels: 3, depth: "uchar", isProgressive: false } as const;

test("decodedBytes counts channels, colour depth and interlacing, not only pixels", () => {
  assert.equal(decodedBytes({ ...rgb, width: 100, height: 10 }), 3_000);
  assert.equal(decodedBytes({ ...rgb, width: 100, height: 10, channels: 4 }), 4_000);
  assert.equal(decodedBytes({ ...rgb, width: 100, height: 10, depth: "ushort" }), 6_000);
  assert.equal(decodedBytes({ ...rgb, width: 100, height: 10, isProgressive: true }), 6_000);
});

test("a small file that needs a gigabyte to open is refused, a 48 megapixel phone photo is not", async () => {
  // Under the 65 megapixel limit, but 16 bits per colour, transparent and interlaced.
  const heavy = await sharp({
    create: { width: 5_000, height: 5_000, channels: 4, background: { r: 120, g: 90, b: 60, alpha: 1 } },
  })
    .toColourspace("rgb16")
    .png({ progressive: true })
    .toBuffer();
  assert.ok(heavy.length < MAX_UPLOAD_BYTES, "the file itself is allowed");
  await assert.rejects(
    () => cleanPhoto(heavy),
    (err: Error) => err instanceof InvalidPhoto && /too much memory/.test(String(err.cause))
  );

  const phone = await sharp({ create: { width: 8_000, height: 6_000, channels: 3, background: "#667788" } })
    .jpeg()
    .toBuffer();
  assert.equal((await sharp(await cleanPhoto(phone)).metadata()).width, 1_600);
});

test("the queue runs a few jobs at a time, keeps the order and refuses when the line is full", async () => {
  const run = createQueue(2, 3);
  let active = 0;
  let most = 0;
  const started: number[] = [];
  const job = (n: number) => async () => {
    started.push(n);
    most = Math.max(most, ++active);
    await new Promise((done) => setTimeout(done, 5));
    active--;
    return n;
  };

  const accepted = [1, 2, 3, 4, 5].map((n) => run(job(n)));
  await assert.rejects(() => run(job(6)), QueueFull);
  assert.deepEqual(await Promise.all(accepted), [1, 2, 3, 4, 5]);
  assert.deepEqual(started, [1, 2, 3, 4, 5]);
  assert.equal(most, 2);
});

test("a job that fails gives its place to the next one", async () => {
  const run = createQueue(1, 5);
  const failed = run(() => Promise.reject(new Error("bad photo")));
  const next = run(async () => "ok");
  await assert.rejects(() => failed, /bad photo/);
  assert.equal(await next, "ok");
  assert.equal(await run(async () => "again"), "again");
});
