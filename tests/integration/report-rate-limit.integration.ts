import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { solveChallenge, type Challenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";

// End-to-end HTTP tests for hybrid report rate limiting (300/hr shared IP ceiling,
// 20/hr per signed-in citizen account, and ALTCHA after 10 anonymous reports per IP).
//   npm run test:rate-limit   (needs DATABASE_URL, secrets, and BASE_URL)
const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ORIGIN = new URL(BASE_URL).origin;
const dbUrl = process.env.DATABASE_URL ?? "";

if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run report rate-limit integration tests against Neon.");
}

const loadOwner = () => import("../../src/server/db/owner");

const createdReportIds: string[] = [];
const createdCitizenIds: string[] = [];
const touchedRateKeys: string[] = [];

after(async () => {
  const { default: sql } = await loadOwner();
  if (createdReportIds.length > 0) {
    await sql`delete from reports where id in ${sql(createdReportIds)}`;
  }
  if (createdCitizenIds.length > 0) {
    await sql`delete from citizen_users where id in ${sql(createdCitizenIds)}`;
  }
  if (touchedRateKeys.length > 0) {
    await sql`delete from staff_rate_limits where rate_key in ${sql(touchedRateKeys)}`;
  }
  await sql.end({ timeout: 5 });
});

// Tiny valid JPEG reused across uploads so the test stays fast while exercising the full pipeline.
let samplePhotoPromise: Promise<Buffer> | null = null;
function samplePhoto() {
  samplePhotoPromise ??= sharp({
    create: { width: 80, height: 80, channels: 3, background: { r: 70, g: 100, b: 130 } },
  })
    .jpeg()
    .toBuffer();
  return samplePhotoPromise;
}

class Jar {
  private cookies = new Map<string, string>();

  store(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0];
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1);
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

const PASSWORD = "o parolă sigură pentru testul de limitare";

async function newSignedInCitizen(ip: string) {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const { emailIndex, encryptText } = await import("../../src/server/security/crypto");

  const id = randomUUID();
  const email = `rl-${id.slice(0, 8)}@example.test`;
  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values (${id}, ${emailIndex(email)}, ${encryptText(email, `citizen:${id}:email`)}, ${await hashPassword(PASSWORD)})
  `;
  createdCitizenIds.push(id);
  touchedRateKeys.push(`report-account:${id}`);

  const jar = new Jar();
  const loginRes = await fetch(`${BASE_URL}/api/citizen/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Forwarded-For": ip },
    body: JSON.stringify({ email, password: PASSWORD, next: "/" }),
  });
  assert.equal(loginRes.status, 200, "test citizen login must succeed");
  jar.store(loginRes);
  return { id, jar };
}

async function solveLiveAltcha(): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/altcha`);
  assert.equal(res.status, 200);
  const challenge = (await res.json()) as Challenge;
  const solution = await solveChallenge({ challenge, deriveKey, counterStart: 5000 });
  assert.ok(solution, "live ALTCHA challenge must be solvable");
  return Buffer.from(JSON.stringify({ challenge, solution })).toString("base64");
}

async function submitReport(opts: { ip: string; jar?: Jar; altcha?: string }) {
  const photo = await samplePhoto();
  const form = new FormData();
  form.set("category", "groapa");
  form.set("description", "test limitare");
  form.set("lat", "47.0245");
  form.set("lng", "28.8322");
  form.set("photo", new Blob([new Uint8Array(photo)], { type: "image/jpeg" }), "p.jpg");
  if (opts.altcha !== undefined) form.set("altcha", opts.altcha);

  const headers: Record<string, string> = {
    Origin: ORIGIN,
    "X-Forwarded-For": opts.ip,
  };
  if (opts.jar) headers.Cookie = opts.jar.header();

  const res = await fetch(`${BASE_URL}/api/reports`, { method: "POST", headers, body: form });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 201 && typeof data.id === "string") {
    createdReportIds.push(data.id);
  }
  return { status: res.status, data, retryAfter: res.headers.get("retry-after") };
}

function testIp(tag: number) {
  const suffix = Math.floor(Math.random() * 200) + 10;
  const ip = `198.51.${tag}.${suffix}`;
  touchedRateKeys.push(`report-ip:${ip}`, `report-anon-ip:${ip}`);
  return ip;
}

test("anonymous IP gets 10 free reports, then needs ALTCHA without draining report-ip; signed-in citizens on the same IP stay independent", async () => {
  const { default: sql } = await loadOwner();
  const ip = testIp(100);

  // First 10 anonymous submissions pass without ALTCHA.
  for (let i = 0; i < 10; i++) {
    const r = await submitReport({ ip });
    assert.equal(r.status, 201, `anonymous report #${i + 1} should succeed`);
  }

  // 11th anonymous submission without ALTCHA returns 400 { challenge: true } and does not touch report-ip.
  const needChallenge = await submitReport({ ip });
  assert.equal(needChallenge.status, 400);
  assert.equal(needChallenge.data.challenge, true);

  // Invalid ALTCHA is refused without touching report-ip.
  const badChallenge = await submitReport({ ip, altcha: "invalid-payload" });
  assert.equal(badChallenge.status, 400);
  assert.equal(badChallenge.data.challenge, true);

  const [ipRowBefore] = await sql<{ attempts: number }[]>`
    select attempts from staff_rate_limits where rate_key = ${`report-ip:${ip}`}
  `;
  assert.equal(ipRowBefore.attempts, 10, "rejected anonymous challenges must not drain report-ip");

  // A real solved ALTCHA lets report #11 through, and replaying the same token is refused.
  const solved = await solveLiveAltcha();
  const withChallenge = await submitReport({ ip, altcha: solved });
  assert.equal(withChallenge.status, 201, "valid ALTCHA must allow anonymous report past 10/hr");

  const replayed = await submitReport({ ip, altcha: solved });
  assert.equal(replayed.status, 400, "replayed ALTCHA payload must be rejected");
  assert.equal(replayed.data.challenge, true);

  // Signed-in Citizen A on the exact same shared IP needs NO ALTCHA and gets 20/hr of their own.
  const citizenA = await newSignedInCitizen(ip);
  const citizenB = await newSignedInCitizen(ip);

  for (let i = 0; i < 20; i++) {
    const r = await submitReport({ ip, jar: citizenA.jar });
    assert.equal(r.status, 201, `citizen A report #${i + 1} should pass without ALTCHA`);
  }

  // Citizen A's 21st report is blocked at account level (429 + Retry-After) without burning report-ip.
  const overA = await submitReport({ ip, jar: citizenA.jar });
  assert.equal(overA.status, 429);
  assert.ok(Number(overA.retryAfter) >= 1, "429 must include Retry-After header");

  const [ipRowAfterA] = await sql<{ attempts: number }[]>`
    select attempts from staff_rate_limits where rate_key = ${`report-ip:${ip}`}
  `;
  assert.equal(ipRowAfterA.attempts, 31, "11 anonymous + 20 citizen A; blocked 21st must not increment report-ip");

  // Citizen B on the same Wi-Fi is completely unaffected by Citizen A hitting their account cap.
  const okB = await submitReport({ ip, jar: citizenB.jar });
  assert.equal(okB.status, 201, "citizen B on the same shared IP must still be able to report");
});

test("shared IP ceiling allows up to 300 reports/hour and blocks the 301st for both signed-in and anonymous users", async () => {
  const { default: sql } = await loadOwner();
  const ip = testIp(101);
  const citizen = await newSignedInCitizen(ip);

  // Seed report-ip at 299 inside the active 1-hour window.
  await sql`
    insert into staff_rate_limits (rate_key, attempts, first_attempt_at, last_attempt_at)
    values (${`report-ip:${ip}`}, 299, now(), now())
    on conflict (rate_key) do update set attempts = 299, first_attempt_at = now(), last_attempt_at = now()
  `;

  // Report #300 passes.
  const ok300 = await submitReport({ ip, jar: citizen.jar });
  assert.equal(ok300.status, 201, "300th report on shared IP must pass");

  // Report #301 from a signed-in citizen gets 429 with Retry-After.
  const blockedSignedIn = await submitReport({ ip, jar: citizen.jar });
  assert.equal(blockedSignedIn.status, 429);
  assert.ok(Number(blockedSignedIn.retryAfter) >= 1);

  // Report #301 from an anonymous visitor gets 429 even with a valid ALTCHA.
  const solved = await solveLiveAltcha();
  const blockedAnon = await submitReport({ ip, altcha: solved });
  assert.equal(blockedAnon.status, 429);
  assert.ok(Number(blockedAnon.retryAfter) >= 1);
});
