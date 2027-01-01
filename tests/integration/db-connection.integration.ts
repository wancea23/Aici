import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";

// What happens to the visitors when the connection to the database breaks. The app talks to
// Postgres through a small proxy here, so the test can break the connection and leave the database
// itself alone.
const dbUrl = process.env.DATABASE_URL ?? "";
if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run integration tests against Neon.");
}
const database = new URL(dbUrl);

// true: both sides stay connected, but nothing gets through any more
let silent = false;
const visitors = new Set<net.Socket>();

const proxy = net.createServer((app) => {
  const postgres = net.connect(Number(database.port || 5432), database.hostname);
  visitors.add(app);
  for (const [from, to] of [[app, postgres], [postgres, app]]) {
    from.on("data", (bytes) => silent || to.write(bytes));
    from.on("close", () => to.destroy());
    from.on("error", () => {});
  }
  app.on("close", () => visitors.delete(app));
});

// Says goodbye politely, the way a database that restarts does. Done when the app has left too.
const dropEveryone = () => Promise.all([...visitors].map((socket) => once(socket.end(), "close")));

const loadAccess = () => import("../../src/server/db/access");
const loadPool = () => import("../../src/server/db/app");

// One anonymous visitor, with the app's own pool and its own transaction.
async function visit() {
  const { withAccess } = await loadAccess();
  return withAccess({ publicOnly: true }, (tx) => tx`select count(*) from reports`);
}

before(async () => {
  await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
  // Read by the app when it opens its pool, on the first visit.
  const throughProxy = new URL(dbUrl);
  throughProxy.host = `127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  process.env.DATABASE_URL = throughProxy.toString();
  process.env.DB_POOL_MAX = "2";
});

after(async () => {
  const { default: getAppSql } = await loadPool();
  await getAppSql().end({ timeout: 1 });
  visitors.forEach((socket) => socket.destroy());
  proxy.close();
});

test("a connection lost in the middle of a transaction does not cost the pool a place", { timeout: 30_000 }, async () => {
  const { withAccess } = await loadAccess();
  // More times than the pool has places. One lost place each time, and nobody is answered any more.
  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      withAccess({ publicOnly: true }, async (tx) => {
        await Promise.all([tx`select pg_sleep(10)`, dropEveryone()]);
      })
    );
  }
  const answers = await Promise.all(Array.from({ length: 10 }, visit));
  assert.equal(answers.length, 10);
});

test("a database that stops answering gives an error in seconds, and the site works again after it", { timeout: 40_000 }, async () => {
  await visit();
  silent = true;
  const asked = Date.now();
  await assert.rejects(visit());
  assert.ok(Date.now() - asked < 15_000, `the visitor waited ${Date.now() - asked} ms`);

  silent = false;
  await dropEveryone();
  await visit();
});
