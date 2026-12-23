import { test } from "node:test";
import assert from "node:assert/strict";
import { shortCache } from "../../src/server/short-cache";

test("many visitors at once cause one query", async () => {
  let queries = 0;
  const get = shortCache(1000, async (key: string) => {
    queries++;
    return `list for ${key}`;
  });
  const answers = await Promise.all(Array.from({ length: 100 }, () => get("public")));
  assert.equal(queries, 1);
  assert.ok(answers.every((a) => a === "list for public"));
});

test("each key has its own answer", async () => {
  const get = shortCache(1000, async (details: boolean) => (details ? "with details" : "without"));
  assert.equal(await get(true), "with details");
  assert.equal(await get(false), "without");
});

test("the answer is read again once it is too old", async () => {
  let queries = 0;
  const get = shortCache(200, async () => ++queries);
  assert.equal(await get("x"), 1);
  assert.equal(await get("x"), 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await get("x"), 2);
});

test("a failed query is not kept, the next visitor tries again", async () => {
  let queries = 0;
  const get = shortCache(1000, async () => {
    queries++;
    if (queries === 1) throw new Error("database down");
    return "ok";
  });
  await assert.rejects(get("x"));
  assert.equal(await get("x"), "ok");
  assert.equal(queries, 2);
});
