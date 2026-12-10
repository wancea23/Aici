import { test } from "node:test";
import assert from "node:assert/strict";
import type { LimitState, Rule } from "../../src/server/security/rate-limit";
import {
  checkAnonymousReportLimit,
  checkSignedInReportLimit,
  reportBlockedMessage,
  reportChallengeMessage,
  reportRateRules,
  type ReportRateDeps,
} from "../../src/features/reports/rate-limit";

// In-memory store matching the Postgres semantics of peek(), hit() and hitFree().
function makeMemoryStore(validTokens: Set<string> = new Set()) {
  const counts = new Map<string, number>();
  let verifyCalls = 0;

  const key = (rule: Rule, id: string) => `${rule.name}:${id}`;

  const deps: ReportRateDeps = {
    async peek(rule, id): Promise<LimitState> {
      const n = counts.get(key(rule, id)) ?? 0;
      if (n >= rule.max) return { blocked: true, retryAfter: 1800, needsChallenge: false };
      return {
        blocked: false,
        retryAfter: 0,
        needsChallenge: rule.challengeAfter !== undefined && n >= rule.challengeAfter,
      };
    },
    async hit(rule, id): Promise<LimitState> {
      const k = key(rule, id);
      const next = (counts.get(k) ?? 0) + 1;
      counts.set(k, next);
      return { blocked: next > rule.max, retryAfter: 1800, needsChallenge: false };
    },
    async hitFree(rule, id): Promise<LimitState> {
      const freeLimit = rule.challengeAfter ?? rule.max;
      const k = key(rule, id);
      const cur = counts.get(k) ?? 0;
      const next = cur <= freeLimit ? cur + 1 : cur;
      counts.set(k, next);
      if (next > freeLimit) return { blocked: false, retryAfter: 1800, needsChallenge: true };
      return { blocked: false, retryAfter: 0, needsChallenge: false };
    },
    async verifyAltcha(payload): Promise<boolean> {
      verifyCalls++;
      if (typeof payload !== "string" || !validTokens.has(payload)) return false;
      // Single-use like verifyAltcha's replay cache.
      validTokens.delete(payload);
      return true;
    },
  };

  return {
    deps,
    countOf: (rule: Rule, id: string) => counts.get(key(rule, id)) ?? 0,
    setCount: (rule: Rule, id: string, value: number) => counts.set(key(rule, id), value),
    verifyCalls: () => verifyCalls,
  };
}

test("report rate-limit rules use 300/hr IP ceiling, 20/hr account cap, and ALTCHA after 10 anonymous reports", () => {
  assert.equal(reportRateRules.ip.max, 300);
  assert.equal(reportRateRules.ip.windowSec, 3600);
  assert.equal(reportRateRules.account.max, 20);
  assert.equal(reportRateRules.account.windowSec, 3600);
  assert.equal(reportRateRules.anonIp.challengeAfter, 10);
  assert.equal(reportRateRules.anonIp.max, 300);
  assert.ok(reportRateRules.nearbyIp.max >= reportRateRules.ip.max);
});

test("anonymous visitors get 10 free reports per IP, then require ALTCHA without draining the shared IP cap", async () => {
  const tokens = new Set(["ok-1", "ok-2"]);
  const store = makeMemoryStore(tokens);
  const ip = "198.51.100.10";

  for (let i = 0; i < 10; i++) {
    assert.deepEqual(await checkAnonymousReportLimit(ip, undefined, store.deps), { ok: true });
  }
  assert.equal(store.countOf(reportRateRules.ip, ip), 10);
  assert.equal(store.countOf(reportRateRules.anonIp, ip), 10);

  // Repeated unchallenged requests require ALTCHA and never drain the shared IP counter.
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await checkAnonymousReportLimit(ip, undefined, store.deps), {
      ok: false,
      kind: "challenge",
      reason: "required",
    });
  }
  assert.equal(store.countOf(reportRateRules.ip, ip), 10);
  assert.equal(store.countOf(reportRateRules.anonIp, ip), 11);

  // Invalid ALTCHA is refused without touching report-ip.
  assert.deepEqual(await checkAnonymousReportLimit(ip, "bogus", store.deps), {
    ok: false,
    kind: "challenge",
    reason: "invalid",
  });
  assert.equal(store.countOf(reportRateRules.ip, ip), 10);

  // A valid ALTCHA lets report #11 through, and replaying it fails.
  assert.deepEqual(await checkAnonymousReportLimit(ip, "ok-1", store.deps), { ok: true });
  assert.equal(store.countOf(reportRateRules.ip, ip), 11);
  assert.deepEqual(await checkAnonymousReportLimit(ip, "ok-1", store.deps), {
    ok: false,
    kind: "challenge",
    reason: "invalid",
  });
  assert.equal(store.countOf(reportRateRules.ip, ip), 11);
});

test("signed-in citizens get independent 20/hr budgets on a shared Wi-Fi without triggering ALTCHA", async () => {
  const store = makeMemoryStore();
  const ip = "198.51.100.20";

  // Anonymous traffic already tripped ALTCHA on this school Wi-Fi.
  store.setCount(reportRateRules.anonIp, ip, 11);
  store.setCount(reportRateRules.ip, ip, 10);

  // Citizen A sends 20 reports with no ALTCHA; the 21st is blocked per-account without burning report-ip.
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(await checkSignedInReportLimit(ip, "citizen-a", store.deps), { ok: true });
  }
  assert.equal(store.countOf(reportRateRules.ip, ip), 30);

  const over = await checkSignedInReportLimit(ip, "citizen-a", store.deps);
  assert.deepEqual(over, { ok: false, kind: "blocked", scope: "account", retryAfter: 1800 });
  assert.equal(store.countOf(reportRateRules.ip, ip), 30, "account limit must not burn shared IP quota");

  // Citizen B on the exact same IP still has their own full 20/hr quota.
  assert.deepEqual(await checkSignedInReportLimit(ip, "citizen-b", store.deps), { ok: true });
  assert.equal(store.countOf(reportRateRules.account, "citizen-b"), 1);
  assert.equal(store.countOf(reportRateRules.ip, ip), 31);
  assert.equal(store.verifyCalls(), 0);
});

test("shared 300/hr IP ceiling blocks both signed-in and anonymous requests fast", async () => {
  const store = makeMemoryStore(new Set(["valid-token"]));
  const ip = "198.51.100.30";

  store.setCount(reportRateRules.ip, ip, 299);
  assert.deepEqual(await checkSignedInReportLimit(ip, "citizen-c", store.deps), { ok: true });
  assert.equal(store.countOf(reportRateRules.ip, ip), 300);

  // Signed-in citizen is blocked at IP scope without consuming their account quota.
  const signedInBlocked = await checkSignedInReportLimit(ip, "citizen-d", store.deps);
  assert.deepEqual(signedInBlocked, { ok: false, kind: "blocked", scope: "ip", retryAfter: 1800 });
  assert.equal(store.countOf(reportRateRules.account, "citizen-d"), 0);

  // Anonymous user is blocked before verifying ALTCHA.
  const anonBlocked = await checkAnonymousReportLimit(ip, "valid-token", store.deps);
  assert.deepEqual(anonBlocked, { ok: false, kind: "blocked", scope: "ip", retryAfter: 1800 });
  assert.equal(store.verifyCalls(), 0);
});

test("rate-limit messages explain account, network, and challenge states in Romanian", () => {
  assert.match(reportBlockedMessage("account", "10 minute"), /20 de sesizări pe oră.*10 minute/);
  assert.match(reportBlockedMessage("ip", "10 minute"), /rețea.*10 minute/);
  assert.match(reportChallengeMessage("required"), /verificarea/);
  assert.match(reportChallengeMessage("invalid"), /expirat/);
});
