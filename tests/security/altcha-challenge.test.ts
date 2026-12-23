import { test } from "node:test";
import assert from "node:assert/strict";

process.env.ALTCHA_HMAC_KEY = "33".repeat(32);
process.env.STAFF_PASSWORD_PEPPER = "11".repeat(32);
process.env.DATA_ENCRYPTION_KEY = "22".repeat(32);

test("a puzzle costs the visitor real work and ends after 10 minutes", async () => {
  const { newChallenge } = await import("../../src/server/security/altcha");
  const { parameters } = await newChallenge();
  assert.ok(parameters.cost >= 5000, `cost ${parameters.cost}`);
  const left = Number(parameters.expiresAt) * 1000 - Date.now();
  assert.ok(left > 9 * 60_000 && left <= 10 * 60_000 + 1000, `ends in ${left} ms`);
});
