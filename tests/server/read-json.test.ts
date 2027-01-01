import { test } from "node:test";
import assert from "node:assert/strict";
import { readJson } from "../../src/server/http/read-json";

const post = (body?: BodyInit) => new Request("http://localhost/", { method: "POST", body, duplex: "half" } as RequestInit);

test("readJson gives the object, and null for a body that is broken or missing", async () => {
  assert.deepEqual(await readJson(post('{"note":"groapă"}')), { note: "groapă" });
  assert.equal(await readJson(post('{"note":')), null);
  assert.equal(await readJson(post()), null);
});

test("readJson stops reading a body that is too big", async () => {
  let sent = 0;
  // never ends by itself, and doesn't say how long it is
  const endless = new ReadableStream({
    pull(body) {
      sent += 1000;
      body.enqueue(Buffer.alloc(1000, "["));
    },
  });
  assert.equal(await readJson(post(endless)), null);
  assert.ok(sent < 40_000, `${sent} bytes were read`);
});
