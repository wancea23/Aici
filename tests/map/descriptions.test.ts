import { test } from "node:test";
import assert from "node:assert/strict";
import { loadDescriptions } from "../../src/features/map/descriptions";

test("the descriptions are asked for once, and again only after a failure", async (t) => {
  const answers = [new Response("", { status: 500 }), Response.json({ a: "groapă" }), Response.json({})];
  const ask = t.mock.method(globalThis, "fetch", async () => answers.shift()!);

  await assert.rejects(Promise.all([loadDescriptions(), loadDescriptions()]));
  assert.equal(ask.mock.callCount(), 1, "two cards share one request");

  assert.deepEqual(await loadDescriptions(), { a: "groapă" });
  assert.deepEqual(await loadDescriptions(), { a: "groapă" });
  assert.equal(ask.mock.callCount(), 2, "the good answer is kept");
});
