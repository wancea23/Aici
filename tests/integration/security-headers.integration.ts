import { test } from "node:test";
import assert from "node:assert/strict";
import { call } from "./security-helpers";

// Exact values: "max-age=" alone is also found in "max-age=0", which turns HSTS off.
const expected = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(self), geolocation=(self), microphone=()",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
};

test("pages, redirects, API answers and errors all carry the exact security headers", async () => {
  for (const path of ["/", "/map", "/login", "/dashboard", "/profile", "/api/auth/altcha", "/api/reports", "/no-such-page"]) {
    const { headers } = await call(path);
    for (const [name, value] of Object.entries(expected)) assert.equal(headers.get(name), value, `${path}: ${name}`);
    assert.equal(headers.get("x-powered-by"), null, path);
  }
});
