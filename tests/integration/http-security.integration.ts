import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import sharp from "sharp";

const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ORIGIN = new URL(BASE_URL).origin;
const dbUrl = process.env.DATABASE_URL ?? "";

if (dbUrl && /neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run HTTP integration tests against Neon.");
}

const loadOwner = () => import("../../src/server/db/owner");

function extractNonce(csp: string): string | null {
  const match = csp.match(/'nonce-([^']+)'/);
  return match ? match[1] : null;
}

function directiveValue(csp: string, name: string): string[] {
  const found = csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));
  return found ? found.slice(name.length + 1).trim().split(/\s+/) : [];
}

after(async () => {
  if (dbUrl) {
    const { default: sql } = await loadOwner();
    await sql.end({ timeout: 5 });
  }
});

test("public pages return 200 with hardened security headers and a fresh CSP nonce per request", async () => {
  const paths = ["/", "/map", "/sign-in", "/sign-up", "/login", "/privacy"];
  for (const pathname of paths) {
    const res = await fetch(`${BASE_URL}${pathname}`, { redirect: "manual" });
    assert.equal(res.status, 200, `${pathname} should return 200`);
    assert.equal(res.headers.get("x-powered-by"), null, `${pathname} must not leak X-Powered-By`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.ok(res.headers.get("permissions-policy")?.includes("microphone=()"));
    assert.ok(res.headers.get("strict-transport-security")?.includes("max-age="));

    const csp = res.headers.get("content-security-policy") ?? "";
    assert.ok(csp.length > 0, `${pathname} must carry Content-Security-Policy`);
    const scriptSrc = directiveValue(csp, "script-src");
    const styleSrc = directiveValue(csp, "style-src");
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), `${pathname} script-src must not allow unsafe-inline`);
    assert.ok(!scriptSrc.includes("'unsafe-eval'"), `${pathname} prod script-src must not allow unsafe-eval`);
    assert.ok(!styleSrc.includes("'unsafe-inline'"), `${pathname} style-src must not allow unsafe-inline`);
    assert.deepEqual(directiveValue(csp, "frame-ancestors"), ["'none'"]);
    assert.deepEqual(directiveValue(csp, "object-src"), ["'none'"]);
    assert.ok(extractNonce(csp), `${pathname} CSP must include a nonce`);
  }

  // Two consecutive requests must never share a nonce.
  const [r1, r2] = await Promise.all([fetch(`${BASE_URL}/`), fetch(`${BASE_URL}/`)]);
  const n1 = extractNonce(r1.headers.get("content-security-policy") ?? "");
  const n2 = extractNonce(r2.headers.get("content-security-policy") ?? "");
  assert.ok(n1 && n2 && n1 !== n2, "every response must receive a fresh CSP nonce");
});

test("the installable app's files are public, linked and checked for updates every time", async () => {
  const types = {
    "/manifest.webmanifest": "application/manifest+json",
    "/sw.js": "javascript",
    "/offline.html": "text/html",
    "/offline.css": "text/css",
    "/icons/icon-192.png": "image/png",
    "/icons/icon-512.png": "image/png",
    "/icons/icon-maskable-512.png": "image/png",
  };
  for (const [pathname, type] of Object.entries(types)) {
    const res = await fetch(`${BASE_URL}${pathname}`, { redirect: "manual" });
    assert.equal(res.status, 200, pathname);
    assert.ok(res.headers.get("content-type")?.includes(type), `${pathname} is ${res.headers.get("content-type")}`);
  }

  // A worker the browser may keep for a day would delay every later fix to it.
  const worker = await fetch(`${BASE_URL}/sw.js`);
  assert.match(worker.headers.get("cache-control") ?? "", /max-age=0|no-cache/);

  const home = await (await fetch(`${BASE_URL}/`)).text();
  assert.match(home, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(home, /<link rel="apple-touch-icon"/);
  assert.match(home, /<meta name="theme-color" content="#0f766e"/);
});

test("the map and ALTCHA workers are served, without them there are no pins and no sign up", async () => {
  // Both come from inside npm packages, so an update can move or empty them.
  for (const pathname of ["/maplibre/maplibre-gl-worker.mjs", "/altcha/pbkdf2.js"]) {
    const res = await fetch(`${BASE_URL}${pathname}`);
    assert.equal(res.status, 200, pathname);
    assert.match(res.headers.get("content-type") ?? "", /^text\/javascript/, pathname);
    assert.ok((await res.arrayBuffer()).byteLength > 1024, `${pathname} is empty`);
  }
});

test("search engines may not list or keep what people write, the pages may be found", async () => {
  for (const pathname of ["/api/reports/descriptions", `/api/media/${randomUUID()}`, "/api/reports/nearby?category=groapa&lat=47&lng=28.8"]) {
    const res = await fetch(`${BASE_URL}${pathname}`);
    assert.equal(res.headers.get("x-robots-tag"), "noindex, noarchive", pathname);
  }
  const descriptions = new Set<string>();
  for (const pathname of ["/", "/map", "/privacy", "/sign-in", "/sign-up", "/forgot-password"]) {
    const res = await fetch(`${BASE_URL}${pathname}`);
    assert.equal(res.headers.get("x-robots-tag"), null, pathname);
    const html = await res.text();
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1];
    assert.ok(description, `${pathname} says what it is about`);
    descriptions.add(description);
    assert.match(html, /<meta property="og:image" content="[^"]+"/, `${pathname} has a picture for shared links`);
  }
  assert.equal(descriptions.size, 6, "each page has its own description");
  // On purpose: disallowed there, an address would never be opened and its header never read.
  assert.equal((await fetch(`${BASE_URL}/robots.txt`)).status, 404, "robots.txt");
});

test("unauthenticated visitors are redirected away from staff and citizen protected routes", async () => {
  for (const staffPath of ["/dashboard", "/reports", "/admin", "/account"]) {
    const res = await fetch(`${BASE_URL}${staffPath}`, { redirect: "manual" });
    assert.equal(res.status, 307, `${staffPath} should redirect unauthenticated visitors`);
    assert.ok(res.headers.get("location")?.includes("/login"), `${staffPath} should redirect to /login`);
    const body = await res.text();
    assert.ok(body.length < 512, `${staffPath} redirect should not leak a rendered page body`);
  }

  const profileRes = await fetch(`${BASE_URL}/profile`, { redirect: "manual" });
  assert.equal(profileRes.status, 307);
  assert.ok(profileRes.headers.get("location")?.includes("/sign-in"));

  // Staff API and citizen export API deny unauthenticated requests.
  const reportsList = await fetch(`${BASE_URL}/api/reports`, { redirect: "manual" });
  assert.ok(reportsList.status === 307 || reportsList.status === 401);

  const exportRes = await fetch(`${BASE_URL}/api/citizen/export`, { redirect: "manual" });
  assert.equal(exportRes.status, 401);

  const statusPatch = await fetch(`${BASE_URL}/api/reports/${randomUUID()}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ status: "rezolvat" }),
  });
  assert.equal(statusPatch.status, 401);
});

test("legacy Romanian paths redirect permanently and invalid media IDs return 404", async () => {
  const legacy = await fetch(`${BASE_URL}/harta`, { redirect: "manual" });
  assert.equal(legacy.status, 308);
  assert.ok(legacy.headers.get("location")?.endsWith("/map"));

  const badMedia = await fetch(`${BASE_URL}/api/media/not-a-uuid`);
  assert.equal(badMedia.status, 404);

  const altcha = await fetch(`${BASE_URL}/api/auth/altcha`);
  assert.equal(altcha.status, 200);
  const challenge = (await altcha.json()) as {
    parameters?: { algorithm?: string; nonce?: string; salt?: string };
    signature?: string;
  };
  assert.equal(challenge.parameters?.algorithm, "PBKDF2/SHA-256");
  assert.equal(typeof challenge.parameters?.nonce, "string");
  assert.equal(typeof challenge.parameters?.salt, "string");
  assert.equal(typeof challenge.signature, "string");
});

test("worker files are kept for a year under their version, and nothing else from the packages is served", async () => {
  const versionOf = (name: string) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")).version;
  const workers = {
    [`/maplibre/${versionOf("maplibre-gl")}/maplibre-gl-worker.mjs`]: "/maplibre/maplibre-gl-worker.mjs",
    [`/maplibre/${versionOf("maplibre-gl")}/maplibre-gl-shared.mjs`]: "/maplibre/maplibre-gl-shared.mjs",
    [`/altcha/${versionOf("altcha")}/pbkdf2.js`]: "/altcha/pbkdf2.js",
  };
  for (const [current, unversioned] of Object.entries(workers)) {
    const res = await fetch(`${BASE_URL}${current}`);
    assert.equal(res.status, 200, current);
    assert.match(res.headers.get("content-type") ?? "", /javascript/);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=31536000.*immutable/, current);

    // the address from before, still asked for by pages that were open during an update
    const old = await fetch(`${BASE_URL}${unversioned}`);
    assert.equal(old.status, 200, unversioned);
    assert.equal(old.headers.get("cache-control"), "no-cache", unversioned);
    assert.equal(await old.text(), await res.text());

    const other = await fetch(`${BASE_URL}${current.replace(/[^/]+$/, "package.json")}`);
    assert.equal(other.status, 404);
  }
});

test("CSRF, upload validation, and Moldova boundary checks block hostile submissions", async () => {
  // Foreign origin -> 403 (V5 from OWASP ZAP scan)
  const foreignRes = await fetch(`${BASE_URL}/api/reports`, {
    method: "POST",
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(foreignRes.status, 403);

  // Missing origin -> 403
  const missingOriginRes = await fetch(`${BASE_URL}/api/reports`, { method: "POST" });
  assert.equal(missingOriginRes.status, 403);

  // Spoofed SVG uploaded as a .jpg -> 400
  const spoofForm = new FormData();
  spoofForm.set("category", "groapa");
  spoofForm.set("description", "test");
  spoofForm.set("lat", "47.0245");
  spoofForm.set("lng", "28.8322");
  spoofForm.set("photo", new Blob(["<svg onload=alert(1)></svg>"], { type: "image/jpeg" }), "fake.jpg");
  const spoofRes = await fetch(`${BASE_URL}/api/reports`, {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: spoofForm,
  });
  assert.equal(spoofRes.status, 400);

  // Coordinates outside Moldova (Bucharest) -> 400
  const validJpeg = await sharp({
    create: { width: 80, height: 80, channels: 3, background: { r: 80, g: 90, b: 100 } },
  })
    .jpeg()
    .toBuffer();
  const outsideForm = new FormData();
  outsideForm.set("category", "groapa");
  outsideForm.set("description", "outside");
  outsideForm.set("lat", "44.4268");
  outsideForm.set("lng", "26.1025");
  outsideForm.set("photo", new Blob([new Uint8Array(validJpeg)], { type: "image/jpeg" }), "photo.jpg");
  const outsideRes = await fetch(`${BASE_URL}/api/reports`, {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: outsideForm,
  });
  assert.equal(outsideRes.status, 400);
});

test("end-to-end report upload encrypts data at rest, strips EXIF, matches nearby, and verifies Repr-Digest", async () => {
  const jpegWithExif = await sharp({
    create: { width: 240, height: 180, channels: 3, background: { r: 100, g: 120, b: 140 } },
  })
    .withExif({ IFD0: { Make: "LeakPhone", Model: "PrivateGPS" } })
    .jpeg()
    .toBuffer();

  const xssDesc = "Groapa mare <img src=x onerror=alert(1)>";
  const form = new FormData();
  form.set("category", "groapa");
  form.set("description", xssDesc);
  form.set("lat", "47.01891");
  form.set("lng", "28.84129");
  form.set("photo", new Blob([new Uint8Array(jpegWithExif)], { type: "image/jpeg" }), "street.jpg");

  const createRes = await fetch(`${BASE_URL}/api/reports`, {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: form,
  });
  assert.equal(createRes.status, 201, `expected 201, got ${createRes.status}`);
  const created = (await createRes.json()) as { id: string };
  assert.match(created.id, /^[0-9a-f-]{36}$/i);

  // Duplicate check sees the newly created open report.
  const nearbyRes = await fetch(
    `${BASE_URL}/api/reports/nearby?category=groapa&lat=47.01891&lng=28.84129`
  );
  assert.equal(nearbyRes.status, 200);
  const nearby = (await nearbyRes.json()) as Array<{ id: string }>;
  assert.ok(nearby.some((g) => g.id === created.id), "nearby check must return the newly created report");

  // Media route serves cleaned WebP with matching RFC 9530 Repr-Digest and zero EXIF.
  const mediaRes = await fetch(`${BASE_URL}/api/media/${created.id}`);
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get("content-type"), "image/webp");
  assert.equal(mediaRes.headers.get("x-content-type-options"), "nosniff");
  const digestHeader = mediaRes.headers.get("repr-digest") ?? "";
  const downloaded = Buffer.from(await mediaRes.arrayBuffer());
  const expectedDigest = `sha-256=:${createHash("sha256").update(downloaded).digest("base64")}:`;
  assert.equal(digestHeader, expectedDigest);

  const meta = await sharp(downloaded).metadata();
  assert.equal(meta.format, "webp");
  assert.equal(meta.exif, undefined, "served photo must not retain EXIF");

  // Direct DB check (when DATABASE_URL is available): verify AES-GCM encryption & tamper refusal.
  if (dbUrl) {
    const { default: sql } = await loadOwner();
    const [row] = await sql<{ description: string; location: string; lat: number; lng: number }[]>`
      select description, location, ST_Y(geom) as lat, ST_X(geom) as lng
      from reports where id = ${created.id}
    `;
    assert.ok(row.description.startsWith("enc:v1:"), "description must be encrypted at rest");
    assert.ok(!row.description.includes("Groapa"), "plaintext description must never be stored");
    assert.ok(row.location.startsWith("enc:v1:"), "exact location must be encrypted at rest");
    assert.equal(row.lat, 47.019, "geom latitude must be rounded to 3 decimals");
    assert.equal(row.lng, 28.841, "geom longitude must be rounded to 3 decimals");

    const [photoRow] = await sql<{ first_byte: number; sha256: string }[]>`
      select get_byte(data, 0) as first_byte, sha256
      from report_photos where report_id = ${created.id}
    `;
    assert.equal(photoRow.first_byte, 1, "photo blob must start with encryption version byte 1");
    assert.match(photoRow.sha256, /^[0-9a-f]{64}$/);

    // Tamper with stored fingerprint -> media endpoint must fail closed with 500 (SR-06).
    await sql`update report_photos set sha256 = ${"0".repeat(64)} where report_id = ${created.id}`;
    const tamperedRes = await fetch(`${BASE_URL}/api/media/${created.id}`);
    assert.equal(tamperedRes.status, 500, "tampered photo fingerprint must be refused");
  }
});
