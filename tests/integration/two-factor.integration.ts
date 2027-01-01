import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Two-step sign in, end to end, against a running build (`next start`) and its local database,
// the same way the browser does it: password, then the code from the app, with cookies.
//   npm run test:2fa   (needs DATABASE_URL, the secrets and BASE_URL, like test:http)
const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ORIGIN = new URL(BASE_URL).origin;
const dbUrl = process.env.DATABASE_URL ?? "";

if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run two-factor integration tests against Neon.");
}

const loadOwner = () => import("../../src/server/db/owner");
const loadTotp = () => import("../../src/server/security/totp");

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

// A tiny cookie jar: what the server sets is sent back, an emptied cookie is dropped.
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

  has(part: string) {
    return [...this.cookies.keys()].some((name) => name.includes(part));
  }

  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

async function post(jar: Jar, path: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: jar.header() },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  jar.store(res);
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

// The key from the setup answer back to bytes, the way the phone app reads it.
function fromBase32(text: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const out: number[] = [];
  let value = 0;
  let bits = 0;
  for (const ch of text.replace(/\s/g, "")) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

// What the phone shows `offset` steps of 30 seconds from now.
async function appCode(key: string, offset = 0) {
  const { hotp, timeStep } = await loadTotp();
  return hotp(fromBase32(key), timeStep() + offset);
}

const PASSWORD = "o parolă destul de lungă pentru test 2fa";

async function newCitizen() {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const { emailIndex, encryptText } = await import("../../src/server/security/crypto");
  const id = randomUUID();
  const email = `tf-${id.slice(0, 8)}@example.test`;
  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values (${id}, ${emailIndex(email)}, ${encryptText(email, `citizen:${id}:email`)}, ${await hashPassword(PASSWORD)})
  `;
  return { id, email };
}

async function newStaff(role: "operator" | "admin" = "operator") {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const email = `tf-staff-${randomUUID().slice(0, 8)}@example.test`;
  const [row] = await sql<{ id: string }[]>`
    insert into staff_users (email, password_hash, role) values (${email}, ${await hashPassword(PASSWORD)}, ${role})
    returning id
  `;
  return { id: row.id, email };
}

test("citizen: turn on, sign in with the app code and a backup code, each only once, turn off", async () => {
  const { default: sql } = await loadOwner();
  const { email, id } = await newCitizen();
  const login = (jar: Jar) => post(jar, "/api/citizen/login", { email, password: PASSWORD, next: "/profile" });

  // without two-step sign in the password is enough
  const main = new Jar();
  const other = new Jar();
  assert.deepEqual((await login(main)).data, { next: "/profile" });
  assert.equal((await login(other)).status, 200);

  // setup asks for the password again
  assert.equal((await post(main, "/api/citizen/2fa/setup", { password: "greșită" })).status, 401);
  const setup = await post(main, "/api/citizen/2fa/setup", { password: PASSWORD });
  assert.equal(setup.status, 200);
  const key = setup.data.key as string;
  const qr = setup.data.qr as { size: number; path: string };
  assert.match(key, /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
  assert.ok((setup.data.uri as string).startsWith(`otpauth://totp/Aici:${encodeURIComponent(email)}?secret=${key.replace(/ /g, "")}&`));
  assert.ok(qr.size >= 21 && qr.path.startsWith("M"), "a QR code drawn as one SVG path");

  // the secret is encrypted in the database, and not active before the first code
  const [pending] = await sql`select totp_secret, totp_enabled_at from citizen_users where id = ${id}`;
  assert.ok(pending.totp_secret.startsWith("enc:v1:"));
  assert.ok(!pending.totp_secret.includes(key.replace(/ /g, "")));
  assert.equal(pending.totp_enabled_at, null);

  // a code from too far in the future is refused, the current one turns it on
  assert.equal((await post(main, "/api/citizen/2fa/confirm", { code: await appCode(key, 5) })).status, 400);
  const confirm = await post(main, "/api/citizen/2fa/confirm", { code: await appCode(key) });
  assert.equal(confirm.status, 200);
  const codes = confirm.data.codes as string[];
  assert.equal(codes.length, 10);

  const [on] = await sql`select totp_enabled_at, recovery_codes from citizen_users where id = ${id}`;
  assert.ok(on.totp_enabled_at);
  assert.equal(on.recovery_codes.length, 10);
  assert.ok(on.recovery_codes.every((h: string) => /^[0-9a-f]{64}$/.test(h)), "only hashes are stored");

  // the other device, signed in with only the password, was signed out; this one stays
  const exportAs = (jar: Jar) => fetch(`${BASE_URL}/api/citizen/export`, { headers: { Cookie: jar.header() } });
  assert.equal((await exportAs(other)).status, 401);
  const exported = await exportAs(main);
  assert.equal(exported.status, 200);

  // the data export says since when, but never carries the secret or the backup codes
  const dump = await exported.text();
  assert.ok(JSON.parse(dump).account.two_factor_enabled_at);
  assert.ok(!dump.includes(key.replace(/ /g, "")) && !codes.some((c) => dump.includes(c)));
  assert.ok(!dump.includes("enc:v1:") && !on.recovery_codes.some((h: string) => dump.includes(h)));

  // now the right password alone opens no session, only the second step
  const phone = new Jar();
  const first = await login(phone);
  assert.deepEqual(first.data, { twoFactor: true });
  assert.ok(phone.has("aici_2fa_citizen") && !phone.has("aici_citizen"), "a challenge cookie, no session");

  // the code step needs that challenge: from another browser it says to start over
  const stranger = await post(new Jar(), "/api/citizen/login/code", { code: await appCode(key) });
  assert.equal(stranger.status, 401);
  assert.equal(stranger.data.restart, true);

  // a citizen challenge doesn't open the staff step either
  assert.equal((await post(phone, "/api/auth/login/code", { code: await appCode(key, 1) })).data.restart, true);

  assert.equal((await post(phone, "/api/citizen/login/code", { code: "000000x" })).status, 401);
  const nextCode = await appCode(key, 1);
  const second = await post(phone, "/api/citizen/login/code", { code: nextCode, next: "/profile" });
  assert.deepEqual(second.data, { next: "/profile" });
  assert.ok(phone.has("aici_citizen") && !phone.has("aici_2fa_citizen"), "session in, challenge gone");
  assert.equal((await exportAs(phone)).status, 200);

  // the same app code a second time is refused, even with a fresh right password
  const replay = new Jar();
  assert.deepEqual((await login(replay)).data, { twoFactor: true });
  assert.equal((await post(replay, "/api/citizen/login/code", { code: nextCode })).status, 401);

  // a backup code works, typed in any case, but only once
  const typed = codes[0].toUpperCase().replace("-", " ");
  assert.equal((await post(replay, "/api/citizen/login/code", { code: typed })).status, 200);
  const again = new Jar();
  await login(again);
  assert.equal((await post(again, "/api/citizen/login/code", { code: codes[0] })).status, 401);
  const [used] = await sql`select cardinality(recovery_codes) as left from citizen_users where id = ${id}`;
  assert.equal(used.left, 9);

  // turning it off needs the password and a code
  assert.equal((await post(main, "/api/citizen/2fa/disable", { password: PASSWORD, code: "123456" })).status, 401);
  assert.equal((await post(main, "/api/citizen/2fa/disable", { password: "greșită", code: codes[1] })).status, 401);
  assert.equal((await post(main, "/api/citizen/2fa/disable", { password: PASSWORD, code: codes[1] })).status, 200);
  const [off] = await sql`select totp_secret, totp_enabled_at, recovery_codes from citizen_users where id = ${id}`;
  assert.deepEqual([off.totp_secret, off.totp_enabled_at, off.recovery_codes], [null, null, []]);
  assert.deepEqual((await login(new Jar())).data, { next: "/profile" });

  // the audit log tells the story, without the citizen's address or browser
  const log = await sql`
    select action, status, ip, details from staff_audit_log
    where target_type = 'citizen_user' and target_id = ${id} order by id
  `;
  const actions = log.map((r) => `${r.action}:${r.status}`);
  for (const expected of [
    "citizen.2fa_setup:failure",
    "citizen.2fa_enable:success",
    "citizen.login_password:success",
    "citizen.login:failure",
    "citizen.2fa_disable:success",
  ]) {
    assert.ok(actions.includes(expected), expected);
  }
  assert.ok(log.some((r) => r.action === "citizen.login" && r.details.second_factor === "recovery"));
  assert.ok(log.every((r) => r.ip === null));
});

test("staff: the code step slows down wrong guesses, checks the account again, an admin can reset it", async () => {
  const { default: sql } = await loadOwner();
  const { email, id } = await newStaff();
  const login = (jar: Jar) => post(jar, "/api/auth/login", { email, password: PASSWORD });

  const desk = new Jar();
  assert.equal((await login(desk)).status, 200);
  const setup = await post(desk, "/api/auth/2fa/setup", { password: PASSWORD });
  const key = setup.data.key as string;
  assert.ok((setup.data.uri as string).startsWith("otpauth://totp/Aici%20Primarie:"), "own name in the app");
  const confirm = await post(desk, "/api/auth/2fa/confirm", { code: await appCode(key) });
  assert.equal(confirm.status, 200);
  const backup = confirm.data.codes as string[];

  // three wrong codes, then even the right one waits (the doubling backoff of rate-limit.ts)
  const guesser = new Jar();
  assert.deepEqual((await login(guesser)).data, { twoFactor: true });
  for (let i = 0; i < 3; i++) {
    assert.equal((await post(guesser, "/api/auth/login/code", { code: "000000" })).status, 401);
  }
  const blocked = await post(guesser, "/api/auth/login/code", { code: await appCode(key, 1) });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.data.retryAfter) >= 1);

  // a right password doesn't clear that counter
  assert.deepEqual((await login(guesser)).data, { twoFactor: true });
  assert.equal((await post(guesser, "/api/auth/login/code", { code: await appCode(key, 1) })).status, 429);

  // an admin turns the account off while the code is being typed: no session
  await new Promise((resolve) => setTimeout(resolve, Number(blocked.data.retryAfter) * 1000 + 200));
  await sql`update staff_users set is_active = false where id = ${id}`;
  const late = await post(guesser, "/api/auth/login/code", { code: await appCode(key, 1) });
  assert.equal(late.status, 401);
  assert.ok(!guesser.has("aici_session"));

  // back on, a backup code works and the login counts for the admin page ("last sign in")
  await sql`update staff_users set is_active = true where id = ${id}`;
  const fresh = new Jar();
  assert.deepEqual((await login(fresh)).data, { twoFactor: true });
  // the right code above signed nobody in, so the wrong guesses before it still count
  const waits = await post(fresh, "/api/auth/login/code", { code: backup[0] });
  assert.equal(waits.status, 429);
  await new Promise((resolve) => setTimeout(resolve, Number(waits.data.retryAfter) * 1000 + 200));
  const ok = await post(fresh, "/api/auth/login/code", { code: backup[0] });
  assert.deepEqual(ok.data, { next: "/dashboard" });
  assert.ok(fresh.has("aici_session") && !fresh.has("aici_2fa_staff"));
  const [last] = await sql`
    select details from staff_audit_log
    where actor_id = ${id} and action = 'auth.login' and status = 'success' order by id desc limit 1
  `;
  assert.equal(last.details.second_factor, "recovery");

  // lost the phone and the codes: an admin turns it off, the old session ends, the password is enough again
  const admin = await newStaff("admin");
  const adminJar = new Jar();
  assert.equal((await post(adminJar, "/api/auth/login", { email: admin.email, password: PASSWORD })).status, 200);
  assert.equal((await post(fresh, `/api/admin/staff/${admin.id}`, { action: "reset_2fa" })).status, 403, "operators can't");
  assert.equal((await post(adminJar, `/api/admin/staff/${id}`, { action: "reset_2fa" })).status, 200);
  const [reset] = await sql`select totp_secret, totp_enabled_at, recovery_codes from staff_users where id = ${id}`;
  assert.deepEqual([reset.totp_secret, reset.totp_enabled_at, reset.recovery_codes], [null, null, []]);
  assert.equal((await post(fresh, "/api/auth/2fa/setup", { password: PASSWORD })).status, 401, "signed out");
  assert.deepEqual((await login(new Jar())).data, { next: "/dashboard" });
});
