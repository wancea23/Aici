import { test } from "node:test";
import assert from "node:assert/strict";

// Smoke check against a deployed instance (defaults to the Vercel beta). Needs no production
// secrets and never creates accounts or reports. The sign in test at the end leaves two failed
// sign ins in the security log, everything else only reads.
const LIVE_URL = (process.env.LIVE_URL ?? "https://aici-seven.vercel.app").replace(/\/$/, "");

// A page without an answer in 15 seconds counts as broken. On its own fetch waits for 5 minutes.
const fetch = (url: string, init?: RequestInit) =>
  globalThis.fetch(url, { signal: AbortSignal.timeout(15_000), ...init });

function directiveValue(csp: string, name: string): string[] {
  const found = csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));
  return found ? found.slice(name.length + 1).trim().split(/\s+/) : [];
}

function extractNonce(csp: string): string | null {
  const match = csp.match(/'nonce-([^']+)'/);
  return match ? match[1] : null;
}

test("live public pages are reachable with hardened security headers and unique CSP nonces", async () => {
  for (const pathname of ["/", "/map", "/sign-in", "/sign-up", "/login", "/privacy"]) {
    const res = await fetch(`${LIVE_URL}${pathname}`, { redirect: "manual" });
    assert.equal(res.status, 200, `${LIVE_URL}${pathname} returned ${res.status}`);
    assert.equal(res.headers.get("x-powered-by"), null, `${pathname} leaked X-Powered-By`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.ok(res.headers.get("strict-transport-security")?.includes("max-age="));

    const csp = res.headers.get("content-security-policy") ?? "";
    assert.ok(csp.length > 0, `${pathname} is missing Content-Security-Policy`);
    assert.ok(!directiveValue(csp, "script-src").includes("'unsafe-inline'"));
    assert.ok(!directiveValue(csp, "script-src").includes("'unsafe-eval'"));
    assert.ok(!directiveValue(csp, "style-src").includes("'unsafe-inline'"));
    assert.ok(extractNonce(csp), `${pathname} CSP missing nonce`);
  }

  const [a, b] = await Promise.all([fetch(`${LIVE_URL}/`), fetch(`${LIVE_URL}/`)]);
  const nA = extractNonce(a.headers.get("content-security-policy") ?? "");
  const nB = extractNonce(b.headers.get("content-security-policy") ?? "");
  assert.ok(nA && nB && nA !== nB, "live responses must issue a fresh CSP nonce per request");
});

test("live map and ALTCHA workers are served, without them there are no pins and no sign up", async () => {
  // Both come from inside npm packages, so an update can move or empty them.
  for (const pathname of ["/maplibre/maplibre-gl-worker.mjs", "/altcha/pbkdf2.js"]) {
    const res = await fetch(`${LIVE_URL}${pathname}`);
    assert.equal(res.status, 200, `${pathname} returned ${res.status}`);
    assert.match(res.headers.get("content-type") ?? "", /^text\/javascript/, pathname);
    assert.ok((await res.arrayBuffer()).byteLength > 1024, `${pathname} is empty`);
  }
});

test("live protected routes enforce auth redirects and legacy URLs redirect cleanly", async () => {
  for (const staffPath of ["/dashboard", "/reports", "/admin"]) {
    const res = await fetch(`${LIVE_URL}${staffPath}`, { redirect: "manual" });
    assert.equal(res.status, 307, `${staffPath} should redirect unauthenticated visitors`);
    assert.ok(res.headers.get("location")?.includes("/login"));
  }

  const profileRes = await fetch(`${LIVE_URL}/profile`, { redirect: "manual" });
  assert.equal(profileRes.status, 307);
  assert.ok(profileRes.headers.get("location")?.includes("/sign-in"));

  const legacy = await fetch(`${LIVE_URL}/harta`, { redirect: "manual" });
  assert.equal(legacy.status, 308);
  assert.ok(legacy.headers.get("location")?.endsWith("/map"));
});

test("live read-only API endpoints and CSRF guard behave as expected", async () => {
  // Verifies DB connectivity + reports.cell migration are healthy in production.
  const nearby = await fetch(
    `${LIVE_URL}/api/reports/nearby?category=groapa&lat=47.0245&lng=28.8322`
  );
  assert.equal(nearby.status, 200, `/api/reports/nearby returned ${nearby.status} (check DB migrations!)`);
  const groups = await nearby.json();
  assert.ok(Array.isArray(groups), "/api/reports/nearby must return a JSON array");

  const altcha = await fetch(`${LIVE_URL}/api/auth/altcha`);
  assert.equal(altcha.status, 200);
  const challenge = (await altcha.json()) as {
    parameters?: { algorithm?: string; nonce?: string; salt?: string };
    signature?: string;
  };
  assert.equal(challenge.parameters?.algorithm, "PBKDF2/SHA-256");
  assert.equal(typeof challenge.parameters?.nonce, "string");
  assert.equal(typeof challenge.signature, "string");

  const badMedia = await fetch(`${LIVE_URL}/api/media/not-a-uuid`);
  assert.equal(badMedia.status, 404);

  // Safe non-mutating CSRF check: rejected at the very first line before touching the database.
  const csrfRes = await fetch(`${LIVE_URL}/api/reports`, {
    method: "POST",
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(csrfRes.status, 403, "cross-origin POST /api/reports must be rejected with 403");
});

test("live sign in reaches its tables, for citizens and for staff", async () => {
  // An address nobody has, a new one each time so the limits of earlier runs don't count. A healthy
  // site says 401. A migration nobody ran or a missing secret says 500.
  const email = `smoke-${Date.now()}@aici.invalid`;
  for (const path of ["/api/citizen/login", "/api/auth/login"]) {
    const res = await fetch(`${LIVE_URL}${path}`, {
      method: "POST",
      headers: { Origin: LIVE_URL, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "nobody has this password" }),
    });
    assert.equal(res.status, 401, `${path} returned ${res.status} (check DB migrations and secrets!)`);
  }
});
