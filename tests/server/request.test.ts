import { test } from "node:test";
import assert from "node:assert/strict";
import { limitKey } from "../../src/server/http/request";
import { poolOptions } from "../../src/server/db/options";

const keyOf = (ip?: string) =>
  limitKey(new Request("http://localhost/", { headers: ip ? { "x-forwarded-for": ip } : {} }));

test("all addresses of one IPv6 network share a limit, other networks and IPv4 don't", () => {
  assert.equal(keyOf("2001:db8:1:2::1"), keyOf("2001:db8:1:2:ffff:abcd:0:9"));
  assert.equal(keyOf("2001:0DB8:0001:0002::1"), keyOf("2001:db8:1:2::7"));
  assert.notEqual(keyOf("2001:db8:1:2::1"), keyOf("2001:db8:1:3::1"));
  assert.equal(keyOf("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(keyOf("203.0.113.7"), "203.0.113.7");
  assert.equal(keyOf("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(keyOf(), "unknown");
});

test("the connection to Neon checks the certificate, a local database needs none", () => {
  assert.equal(poolOptions("postgresql://u:p@ep-x.eu-central-1.aws.neon.tech/db?sslmode=require").ssl, "verify-full");
  assert.equal(poolOptions("postgres://u:p@127.0.0.1:5432/db").ssl, undefined);
});

// The driver's own limits are 0 (wait forever) for a query and 20 seconds between two tries to connect.
test("the wait for a silent database, and before trying it again, is limited", () => {
  const { connect_timeout, query_timeout, queue_timeout, backoff } = poolOptions("postgres://u:p@127.0.0.1:5432/db");
  assert.ok(query_timeout && query_timeout <= 10);
  // A visitor who waits for the first connection must not be sent away before that try is over.
  assert.ok(queue_timeout && connect_timeout && queue_timeout > connect_timeout && queue_timeout <= 15);
  assert.ok(typeof backoff === "function" && backoff(1) < 0.1 && backoff(50) <= 1);
});
