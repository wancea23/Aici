import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  ORIGIN, PASSWORD, call, loadCrypto, loadOwner, loadTokens, newCitizen, newCitizenSession, newReport, newStaff, newStaffSession, testIp,
} from "./security-helpers";

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

// Puts a counter where `attempts` wrong tries would have left it, without making them.
async function setAttempts(key: string, attempts: number) {
  const { default: sql } = await loadOwner();
  await sql`
    insert into staff_rate_limits (rate_key, attempts) values (${key}, ${attempts})
    on conflict (rate_key) do update set attempts = ${attempts}, first_attempt_at = now(), next_allowed_at = null
  `;
}

test("5 wrong passwords and that address has to wait, while the owner still gets in from another", async () => {
  const staff = await newStaff("operator", PASSWORD);
  const citizen = await newCitizen(PASSWORD);
  for (const [path, email] of [["/api/auth/login", staff.email], ["/api/citizen/login", citizen.email]]) {
    const ip = testIp();
    for (let i = 1; i <= 5; i++) {
      assert.equal((await call(path, { body: { email, password: "gresita" }, ip })).status, 401, `${path} try ${i}`);
    }
    const blocked = await call(path, { body: { email, password: PASSWORD }, ip });
    assert.equal(blocked.status, 429, `${path}: the 6th try has to wait, even with the right password`);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    assert.equal((await call(path, { body: { email, password: PASSWORD } })).status, 200, `${path}: the owner is not locked out`);
  }
});

test("after 10 wrong passwords on an account, or 20 from an address, sign in asks for the ALTCHA", async () => {
  const { sha256 } = await loadTokens();
  const { emailIndex } = await loadCrypto();
  const staff = await newStaff("operator", PASSWORD);
  const citizen = await newCitizen(PASSWORD);
  const cases = [
    { path: "/api/auth/login", email: staff.email, account: `login-account:${sha256(staff.email)}`, ip: "login-ip" },
    { path: "/api/citizen/login", email: citizen.email, account: `citizen-login-account:${emailIndex(citizen.email)}`, ip: "citizen-login-ip" },
  ];
  for (const { path, email, account, ip } of cases) {
    await setAttempts(account, 10);
    const asked = await call(path, { body: { email, password: PASSWORD } });
    assert.deepEqual([asked.status, asked.data.challenge], [400, true], `${path}: per account`);
    await setAttempts(account, 0);

    const address = testIp();
    await setAttempts(`${ip}:${address}`, 20);
    const byAddress = await call(path, { body: { email, password: PASSWORD }, ip: address });
    assert.deepEqual([byAddress.status, byAddress.data.challenge], [400, true], `${path}: per address`);
    await setAttempts(`${ip}:${address}`, 50);
    assert.equal((await call(path, { body: { email, password: PASSWORD }, ip: address })).status, 429);
  }
});

test("a borrowed browser can't guess the password through the account pages", async () => {
  const staff = await newStaff("operator", PASSWORD);
  const citizen = await newCitizen(PASSWORD);
  const s = await newStaffSession(staff.id);
  const c = await newCitizenSession(citizen.id);
  const forms: [string, string, unknown, unknown][] = [
    ["/api/auth/password", s.cookie, { current: "gresita", password: "alta parola lunga" }, { current: PASSWORD, password: PASSWORD }],
    ["/api/auth/2fa/setup", s.cookie, { password: "gresita" }, { password: PASSWORD }],
    ["/api/citizen/2fa/setup", c.cookie, { password: "gresita" }, { password: PASSWORD }],
    ["/api/citizen/delete", c.cookie, { password: "gresita", confirm: "STERGE" }, { password: PASSWORD, confirm: "STERGE" }],
  ];
  for (const [path, cookie, wrong, right] of forms) {
    for (let i = 1; i <= 3; i++) {
      const res = await call(path, { body: wrong, cookie });
      assert.ok(res.status === 400 || res.status === 401, `${path} try ${i}: ${res.status}`);
    }
    assert.equal((await call(path, { body: right, cookie })).status, 429, `${path}: the 4th try has to wait`);
  }
});

test("links can't be guessed: 30 wrong ones from an address and it has to wait", async () => {
  const token = "A".repeat(43);
  for (const path of ["/api/auth/invite", "/api/auth/reset", "/api/citizen/reset", "/api/citizen/verify"]) {
    const ip = testIp();
    const { default: sql } = await loadOwner();
    assert.equal((await call(path, { body: { token, password: PASSWORD }, ip })).status, 400);
    const [row] = await sql`select attempts from staff_rate_limits where rate_key = ${`token-ip:${ip}`}`;
    assert.equal(row?.attempts, 1, `${path} counts a wrong link`);
    await setAttempts(`token-ip:${ip}`, 30);
    assert.equal((await call(path, { body: { token, password: PASSWORD }, ip })).status, 429, path);
  }
});

test("the data export, the duplicate check and the social sign in have a ceiling", async () => {
  const { id } = await newCitizen();
  const { cookie } = await newCitizenSession(id);
  for (let i = 0; i < 5; i++) assert.equal((await call("/api/citizen/export", { cookie })).status, 200);
  assert.equal((await call("/api/citizen/export", { cookie })).status, 429);

  const ip = testIp();
  await setAttempts(`nearby-ip:${ip}`, 600);
  assert.equal((await call("/api/reports/nearby?category=groapa&lat=47.02&lng=28.83", { ip })).status, 429);
  await setAttempts(`oauth-start-ip:${ip}`, 60);
  // the browser opens this one itself, so the refusal is our sign in page and not a 429 in JSON
  const refused = await call("/api/citizen/oauth/google", { ip });
  assert.equal(refused.location, `${ORIGIN}/sign-in?oauth_error=too_many&provider=google`);
  assert.deepEqual(refused.headers.getSetCookie(), [], "nothing was started");
});

test("deleting an account needs the password and the word, and takes everything personal with it", async () => {
  const { default: sql } = await loadOwner();
  const { createSignup } = await import("../../src/features/citizens/accounts");
  const { emailIndex } = await loadCrypto();
  const { id, email } = await newCitizen(PASSWORD);
  const { cookie } = await newCitizenSession(id);
  const report = await newReport(id);
  await createSignup(email, "hash");
  const alive = async () => (await sql`select id from citizen_users where id = ${id}`).length === 1;
  const attempt = (body: unknown) => call("/api/citizen/delete", { body, cookie });

  assert.equal((await attempt({ confirm: "STERGE" })).status, 401, "no password");
  assert.equal((await attempt({ password: "gresita", confirm: "STERGE" })).status, 401, "wrong password");
  assert.equal((await attempt({ email, confirm: "STERGE" })).status, 401, "the email is only for accounts without a password");
  await sql`delete from staff_rate_limits where rate_key = ${`citizen-delete:${id}`}`;
  assert.equal((await attempt({ password: PASSWORD, confirm: "da" })).status, 400, "wrong word");
  assert.ok(await alive());

  assert.equal((await attempt({ password: PASSWORD, confirm: "STERGE" })).status, 200);
  assert.ok(!(await alive()));
  assert.equal((await sql`select id from citizen_sessions where user_id = ${id}`).length, 0);
  assert.equal((await sql`select id from citizen_signups where email_hash = ${emailIndex(email)}`).length, 0);
  const [kept] = await sql`select citizen_id from reports where id = ${report}`;
  assert.deepEqual(kept, { citizen_id: null }, "the report stays for the city hall, without the person");
  const [log] = await sql`select ip from staff_audit_log where action = 'citizen.account_delete' and status = 'success' and target_id = ${id}`;
  assert.deepEqual(log, { ip: null });
});

test("a right answer to an ALTCHA puzzle that ran out is refused", async () => {
  const { createChallenge, solveChallenge } = await import("altcha-lib");
  const { deriveKey } = await import("altcha-lib/algorithms/pbkdf2");
  const { verifyAltcha } = await import("../../src/server/security/altcha");
  const solved = async (expiresAt: Date) => {
    // signed with the server's own key, only cheap to solve
    const challenge = await createChallenge({
      algorithm: "PBKDF2/SHA-256", cost: 1, counter: 3, deriveKey, hmacSignatureSecret: process.env.ALTCHA_HMAC_KEY!, expiresAt,
    });
    const solution = await solveChallenge({ challenge, deriveKey });
    return Buffer.from(JSON.stringify({ challenge, solution })).toString("base64");
  };
  assert.equal(await verifyAltcha(await solved(new Date(Date.now() + 60_000))), true);
  assert.equal(await verifyAltcha(await solved(new Date(Date.now() - 60_000))), false);
});
