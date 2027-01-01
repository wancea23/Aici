import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { errorText, send, sendJson } from "../../src/ui/api";

test("a server that never answers ends in a message, not in endless waiting", async () => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket)).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;

  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const asked = mock.method(AbortSignal, "timeout", () => realTimeout(200)); // no 20 s in a test
  try {
    const waiting = sendJson(`http://127.0.0.1:${port}/`, {});
    const tooLong = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("still waiting")), 2000).unref());
    const res = await Promise.race([waiting, tooLong]);
    assert.deepEqual(res, { ok: false, status: 0, data: { error: "Nu am putut contacta serverul. Verifică conexiunea." } });
    assert.deepEqual(asked.mock.calls[0].arguments, [20_000]);
    // a request with a photo says itself how long it may take
    await send(`http://127.0.0.1:${port}/`, {}, 180_000);
    assert.deepEqual(asked.mock.calls[1].arguments, [180_000]);
  } finally {
    asked.mock.restore();
    server.close();
    for (const socket of sockets) socket.destroy(); // or a failed test would wait for them forever
  }
});

test("our own error texts are shown as they are", () => {
  assert.equal(errorText(503, { error: "Primim multe poze chiar acum." }), "Primim multe poze chiar acum.");
  assert.equal(errorText(413, { error: "poza e prea mare" }), "poza e prea mare");
});

test("the host's error pages, which are not our JSON, get a Romanian text", () => {
  assert.match(errorText(413, {}), /Poza e prea mare/);
  for (const status of [500, 502, 504]) assert.match(errorText(status, {}), /Serverul nu răspunde acum/);
  assert.match(errorText(400, {}), /A apărut o eroare/);
  // some hosts put an object where we put a text
  const theirs = { error: { code: "502", message: "Bad gateway" } } as unknown as { error?: string };
  assert.match(errorText(502, theirs), /Serverul nu răspunde acum/);
});
