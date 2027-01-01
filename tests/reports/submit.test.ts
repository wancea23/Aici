import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { attemptFor, sendReport } from "../../src/features/reports/submit";

const photo = new Blob(["a"]);
const pin = { lat: 47.01, lng: 28.86 };

test("the same report keeps its key, any edit makes a new one", () => {
  const first = attemptFor([photo, "groapa", "text", pin], null);
  assert.match(first.key!, /^[0-9a-f-]{36}$/);
  first.sent = first.lost = true;
  assert.equal(attemptFor([photo, "groapa", "text", pin], first), first);

  for (const edited of [
    [new Blob(["a"]), "groapa", "text", pin],
    [photo, "gunoi", "text", pin],
    [photo, "groapa", "text nou", pin],
    [photo, "groapa", "text", { lat: 47.02, lng: 28.86 }],
    [photo, "groapa", "text", null],
  ]) {
    const next = attemptFor(edited, first);
    assert.notEqual(next.key, first.key);
    assert.deepEqual([next.sent, next.lost], [false, false]);
  }
});

test("a second try sends the same key, and both get three minutes", async () => {
  const sent: unknown[] = [];
  const timeout = mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  const server = mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push([url, (init.body as FormData).get("key")]);
    return Response.json({ id: "1" }, { status: 201 });
  });
  try {
    const report = attemptFor([photo], null);
    await sendReport(report, new FormData(), false);
    await sendReport(report, new FormData(), true);
    assert.deepEqual(sent, [["/api/reports", report.key], ["/api/reports?anonymous=1", report.key]]);
    assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[180_000], [180_000]]);
    assert.deepEqual([report.sent, report.lost], [true, false]);
  } finally {
    timeout.mock.restore();
    server.mock.restore();
  }
});

test("a report counts as maybe saved only when no clear answer came", async () => {
  const answers: [boolean, () => Promise<Response>][] = [
    [true, () => Promise.reject(new TypeError("Failed to fetch"))],
    [true, async () => new Response("<h1>Gateway Timeout</h1>", { status: 504 })],
    [true, async () => new Response('{"id": "cut o', { status: 201 })],
    [false, async () => Response.json({ error: "date invalide" }, { status: 400 })],
    [false, async () => Response.json({ error: "Primim multe poze chiar acum." }, { status: 503 })],
    [false, async () => Response.json({ error: "Sesiunea a expirat.", expired: true }, { status: 401 })],
  ];
  for (const [lost, answer] of answers) {
    const server = mock.method(globalThis, "fetch", answer);
    try {
      const report = attemptFor([photo], null);
      await sendReport(report, new FormData(), false);
      assert.equal(report.lost, lost);
    } finally {
      server.mock.restore();
    }
  }
});
