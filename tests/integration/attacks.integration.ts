import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import sharp from "sharp";
import { solveChallenge, type Challenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";

// The attacks that worked in the audit of 22 December 2026, replayed against a running build and
// its local database. Each one has to fail now.
//   npm run test:attacks   (needs DATABASE_URL, the secrets and BASE_URL, like test:http)
const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ORIGIN = new URL(BASE_URL).origin;
const dbUrl = process.env.DATABASE_URL ?? "";

if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run attack tests against Neon.");
}

const loadOwner = () => import("../../src/server/db/owner");
const PASSWORD = "o parolă destul de lungă pentru atacuri";

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

// A new address for every test, so their counters never mix.
const newIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

async function post(path: string, body: unknown, { ip = newIp(), cookie = "" } = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Forwarded-For": ip, Cookie: cookie },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  return {
    status: res.status,
    data: (await res.json().catch(() => ({}))) as Record<string, unknown>,
    cookies: res.headers.getSetCookie().map((line) => line.split(";")[0]),
  };
}

const count = (results: { status: number }[], status: number) => results.filter((r) => r.status === status).length;

async function newCitizen() {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const { emailIndex, encryptText } = await import("../../src/server/security/crypto");
  const id = randomUUID();
  const email = `attack-${id.slice(0, 8)}@example.test`;
  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values (${id}, ${emailIndex(email)}, ${encryptText(email, `citizen:${id}:email`)}, ${await hashPassword(PASSWORD)})
  `;
  return { id, email };
}

async function newStaff(role: "operator" | "admin") {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const email = `attack-staff-${randomUUID().slice(0, 8)}@example.test`;
  const [row] = await sql<{ id: string }[]>`
    insert into staff_users (email, password_hash, role) values (${email}, ${await hashPassword(PASSWORD)}, ${role})
    returning id
  `;
  return { id: row.id, email };
}

async function solvedAltcha() {
  const challenge = (await (await fetch(`${BASE_URL}/api/auth/altcha`)).json()) as Challenge;
  const solution = await solveChallenge({ challenge, deriveKey });
  assert.ok(solution);
  return Buffer.from(JSON.stringify({ challenge, solution })).toString("base64");
}

async function sendReport(photo: Buffer, ip = newIp()) {
  const form = new FormData();
  form.set("category", "groapa");
  form.set("description", "test");
  form.set("lat", "47.0189");
  form.set("lng", "28.8412");
  form.set("photo", new Blob([new Uint8Array(photo)], { type: "image/png" }), "photo.png");
  return fetch(`${BASE_URL}/api/reports`, {
    method: "POST",
    headers: { Origin: ORIGIN, "X-Forwarded-For": ip },
    body: form,
  });
}

const picture = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#667788" }, limitInputPixels: false }).png().toBuffer();

for (const [who, path] of [
  ["citizen", "/api/citizen/login"],
  ["staff", "/api/auth/login"],
] as const) {
  test(`${who} login: passwords sent at the same time don't slip past the limit`, async () => {
    const { email } = who === "citizen" ? await newCitizen() : await newStaff("operator");
    const ip = newIp();
    const burst = await Promise.all(
      Array.from({ length: 30 }, (_, i) => post(path, { email, password: `ghicit-${i}` }, { ip }))
    );
    assert.equal(count(burst, 401), 5, "only the first five guesses are checked");
    assert.equal(count(burst, 429), 25);
  });

  test(`${who} login: a stranger's wrong guesses don't lock the owner out`, async () => {
    const { email } = who === "citizen" ? await newCitizen() : await newStaff("operator");
    const stranger = newIp();
    for (let i = 0; i < 5; i++) await post(path, { email, password: `ghicit-${i}` }, { ip: stranger });
    assert.equal((await post(path, { email, password: PASSWORD }, { ip: stranger })).status, 429, "the stranger waits");
    assert.equal((await post(path, { email, password: PASSWORD })).status, 200, "the owner gets in");
  });
}

test("login: after ten wrong guesses from many addresses everyone solves the ALTCHA, nobody is locked out", async () => {
  const { email } = await newCitizen();
  for (let i = 0; i < 10; i++) await post("/api/citizen/login", { email, password: `ghicit-${i}` });
  const plain = await post("/api/citizen/login", { email, password: PASSWORD });
  assert.equal(plain.status, 400);
  assert.equal(plain.data.challenge, true);
  const solved = await post("/api/citizen/login", { email, password: PASSWORD, altcha: await solvedAltcha() });
  assert.equal(solved.status, 200);
});

test("two-step sign in: codes sent at the same time don't slip past the limit", async () => {
  const { default: sql } = await loadOwner();
  const { startSetup } = await import("../../src/features/two-factor/store");
  const { id, email } = await newCitizen();
  await startSetup("citizen", id, email);
  await sql`update citizen_users set totp_enabled_at = now() where id = ${id}`;
  const login = await post("/api/citizen/login", { email, password: PASSWORD });
  assert.deepEqual(login.data, { twoFactor: true });
  const cookie = login.cookies.join("; ");
  const burst = await Promise.all(
    Array.from({ length: 30 }, (_, i) => post("/api/citizen/login/code", { code: String(100000 + i) }, { cookie }))
  );
  assert.ok(count(burst, 401) <= 3, `at most three codes are checked, got ${count(burst, 401)}`);
});

test("a solved ALTCHA is remembered in the database, so no copy of the server takes it twice", async () => {
  const { verifyAltcha } = await import("../../src/server/security/altcha");
  const altcha = await solvedAltcha();
  // This process plays the second copy of the server: it shares only the database with the build.
  assert.equal(await verifyAltcha(altcha), true);
  const ip = newIp();
  const { default: sql } = await loadOwner();
  await sql`
    insert into staff_rate_limits (rate_key, attempts, first_attempt_at, last_attempt_at)
    values (${`citizen-login-ip:${ip}`}, 25, now(), now())
  `;
  const { email } = await newCitizen();
  const replay = await post("/api/citizen/login", { email, password: PASSWORD, altcha }, { ip });
  assert.equal(replay.status, 400);
  assert.equal(replay.data.challenge, true);
});

test("sign up: opening the email link without the password makes no account", async () => {
  const { createSignup, findCitizenByEmail } = await import("../../src/features/citizens/accounts");
  const { hashPassword } = await import("../../src/server/security/password");
  const email = `victim-${randomUUID().slice(0, 8)}@example.test`;
  // a stranger signs up with the victim's address and a password only the stranger knows
  const token = await createSignup(email, await hashPassword(PASSWORD));

  assert.equal((await post("/api/citizen/verify", { token })).status, 400);
  const wrong = await post("/api/citizen/verify", { token, password: "parola victimei, alta" });
  assert.equal(wrong.status, 401);
  assert.equal(await findCitizenByEmail(email), null, "no account yet");

  // the person who really signed up types the password and is signed in
  const right = await post("/api/citizen/verify", { token, password: PASSWORD });
  assert.equal(right.status, 200);
  assert.ok(right.cookies.some((c) => c.includes("aici_citizen=")));
  assert.equal((await post("/api/citizen/verify", { token, password: PASSWORD })).status, 400, "works once");
});

test("two admins removing each other at the same moment leave one admin", async () => {
  const { default: sql } = await loadOwner();
  const { applyStaffAction } = await import("../../src/features/staff/accounts");
  const others = await sql<{ id: string }[]>`
    update staff_users set is_active = false where role = 'admin' and is_active returning id
  `;
  try {
    for (const action of ["deactivate", "role"] as const) {
      const [a, b] = [await newStaff("admin"), await newStaff("admin")];
      const done = await Promise.all([a, b].map((admin) => applyStaffAction(admin.id, action, "operator")));
      assert.deepEqual(done.sort(), [false, true], action);
      await sql`update staff_users set is_active = false where id in ${sql([a.id, b.id])}`;
    }
  } finally {
    if (others.length > 0) {
      await sql`update staff_users set is_active = true where id in ${sql(others.map((o) => o.id))}`;
    }
  }
});

test("a small file that opens into a huge picture is refused, a phone photo is not", async () => {
  const bomb = await picture(12_000, 12_000);
  assert.ok(bomb.length < 10 * 1024 * 1024, "the file itself is allowed");
  assert.equal((await sendReport(bomb)).status, 400);
  assert.equal((await sendReport(await picture(8_000, 6_000))).status, 201);
});

test("a rejected report's photo is gone everywhere, and capitals in the link change nothing", async () => {
  const { default: sql } = await loadOwner();
  const { id } = (await (await sendReport(await picture(60, 40))).json()) as { id: string };
  const open = () => fetch(`${BASE_URL}/api/media/${id}`);
  const resized = () => fetch(`${BASE_URL}/_next/image?url=${encodeURIComponent(`/api/media/${id}`)}&w=640&q=75`);

  assert.equal((await open()).status, 200);
  assert.equal((await fetch(`${BASE_URL}/api/media/${id.toUpperCase()}`)).status, 200);
  assert.notEqual((await resized()).status, 200, "no second, public copy through the image optimizer");
  await sql`update reports set status = 'respins' where id = ${id}`;
  assert.equal((await open()).status, 404);
  assert.notEqual((await resized()).status, 200);
});

test("a report that isn't a form is a wrong request, not a server error", async () => {
  assert.equal((await post("/api/reports", { category: "groapa" })).status, 400);
});

test("a huge sign in is refused without checking the password in it", async () => {
  const { email } = await newCitizen();
  assert.equal((await post("/api/citizen/login", { email, password: "gresit" })).status, 401);
  assert.equal((await post("/api/citizen/login", { email, password: "gresit", extra: "x".repeat(40_000) })).status, 400);
});
