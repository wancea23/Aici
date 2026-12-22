import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCsp } from "../../src/server/security/csp";

// The whole policy, so a source added to any directive is seen in the review.
test("the content security policy is exactly this", () => {
  const map = "https://tiles.openfreemap.org";
  assert.deepEqual(buildCsp("n0", false).split("; "), [
    "default-src 'self'",
    "script-src 'self' 'nonce-n0' 'strict-dynamic'",
    "style-src 'self' 'nonce-n0'",
    "style-src-elem 'self' 'nonce-n0'",
    "style-src-attr 'unsafe-inline'",
    `img-src 'self' data: blob: ${map}`,
    "font-src 'self' data:",
    `connect-src 'self' ${map}`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ]);
});
