import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  PASSWORD, call, loadCrypto, loadOwner, loadTokens, newCitizen, newCitizenSession, newStaff, newStaffSession, refusing,
} from "./security-helpers";

const loadTotp = () => import("../../src/server/security/totp");

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

type Kind = "staff" | "citizen";
const PATHS = { staff: "/api/auth/login", citizen: "/api/citizen/login" };
const TABLES = { staff: "staff_users", citizen: "citizen_users" };

// Turns two-step sign in on straight in the database and gives back a maker of right codes.
async function withTwoFactor(kind: Kind) {
  const { default: sql } = await loadOwner();
  const { encryptText } = await loadCrypto();
  const { hotp, newTotpSecret, timeStep } = await loadTotp();
  const user = kind === "staff" ? await newStaff("operator", PASSWORD) : await newCitizen(PASSWORD);
  const secret = newTotpSecret();
  await sql`
    update ${sql(TABLES[kind])}
    set totp_secret = ${encryptText(secret.toString("hex"), `${kind}:${user.id}:totp`)}, totp_enabled_at = now()
    where id = ${user.id}
  `;
  // forget the last used step, so that only the challenge stands in the way of a second try
  const code = async () => {
    await sql`update ${sql(TABLES[kind])} set totp_last_step = null where id = ${user.id}`;
    return hotp(secret, timeStep());
  };
  return { ...user, code };
}

// The right password: no session yet, only the cookie for the second step.
async function passwordStep(kind: Kind, email: string) {
  const res = await call(PATHS[kind], { body: { email, password: PASSWORD } });
  assert.equal(res.status, 200, res.text);
  const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]);
  assert.ok(!cookies.some((c) => /aici_(session|citizen)=./.test(c)), "the password alone opens no session");
  const cookie = cookies.find((c) => c.includes("aici_2fa"))!;
  return { cookie, token: cookie.slice(cookie.indexOf("=") + 1) };
}
const sendCode = (kind: Kind, cookie: string, code: string) =>
  call(`${PATHS[kind]}/code`, { body: { code, next: "//evil.example" }, cookie });
const opensSession = (headers: Headers) => headers.getSetCookie().some((c) => /aici_(session|citizen)=[A-Za-z0-9_-]{43}/.test(c));

for (const kind of ["staff", "citizen"] as const) {
  test(`${kind}: the step between password and code lasts 5 minutes and works once`, async () => {
    const { default: sql } = await loadOwner();
    const { sha256 } = await loadTokens();
    const user = await withTwoFactor(kind);

    const late = await passwordStep(kind, user.email);
    const [row] = await sql`
      select round(extract(epoch from expires_at - created_at))::int as ttl from login_challenges where token_hash = ${sha256(late.token)}
    `;
    assert.equal(row.ttl, 300);
    await sql`update login_challenges set expires_at = now() - interval '1 second' where token_hash = ${sha256(late.token)}`;
    const expired = await sendCode(kind, late.cookie, await user.code());
    assert.deepEqual([expired.status, opensSession(expired.headers)], [401, false], "expired");

    const step = await passwordStep(kind, user.email);
    const done = await sendCode(kind, step.cookie, await user.code());
    assert.ok(opensSession(done.headers), done.text);
    assert.equal(done.data.next, kind === "staff" ? "/dashboard" : "/", "the way on stays on this site");
    // the same cookie, copied before it was used, with a code that is right again
    const again = await sendCode(kind, step.cookie, await user.code());
    assert.deepEqual([again.status, opensSession(again.headers)], [401, false], "second use");
  });
}

test("the step of one kind of account is worth nothing to the other", async () => {
  const { default: sql } = await loadOwner();
  const { encryptText } = await loadCrypto();
  const { hotp, newTotpSecret, timeStep } = await loadTotp();
  // A citizen row with the same id as a staff account: the worst case, where only the
  // account_type column of the challenge tells the two apart.
  const staff = await withTwoFactor("staff");
  const citizen = await newCitizen(PASSWORD);
  const secret = newTotpSecret();
  await sql`
    update citizen_users set id = ${staff.id}, totp_enabled_at = now(), totp_secret = ${encryptText(secret.toString("hex"), `citizen:${staff.id}:totp`)}
    where id = ${citizen.id}
  `;
  const { cookie, token } = await passwordStep("staff", staff.email);
  assert.ok(cookie.includes("aici_2fa_staff"));
  const renamed = `__Host-aici_2fa_citizen=${token}; aici_2fa_citizen=${token}`;
  const res = await sendCode("citizen", renamed, hotp(secret, timeStep()));
  assert.deepEqual([res.status, opensSession(res.headers)], [401, false]);
});

for (const kind of ["staff", "citizen"] as const) {
  test(`${kind}: turning it on signs other devices out, and a later setup can't replace the secret`, async () => {
    const { default: sql } = await loadOwner();
    const { decryptText } = await loadCrypto();
    const { hotp, timeStep } = await loadTotp();
    const user = kind === "staff" ? await newStaff("operator", PASSWORD) : await newCitizen(PASSWORD);
    const newSession = kind === "staff" ? newStaffSession : newCitizenSession;
    const [here, elsewhere] = [await newSession(user.id), await newSession(user.id)];
    const base = kind === "staff" ? "/api/auth/2fa" : "/api/citizen/2fa";
    const stored = async () => (await sql`select totp_secret from ${sql(TABLES[kind])} where id = ${user.id}`)[0].totp_secret as string;

    assert.equal((await call(`${base}/setup`, { body: { password: PASSWORD }, cookie: here.cookie })).status, 200);
    const secret = await stored();
    const code = hotp(Buffer.from(decryptText(secret, `${kind}:${user.id}:totp`), "hex"), timeStep());
    assert.equal((await call(`${base}/confirm`, { body: { code }, cookie: here.cookie })).status, 200);

    // somebody with the password and an open session, but without the phone
    assert.equal((await call(`${base}/setup`, { body: { password: PASSWORD }, cookie: elsewhere.cookie })).status, 401, "the other device is signed out");
    assert.equal((await call(`${base}/setup`, { body: { password: PASSWORD }, cookie: here.cookie })).status, 409);
    assert.equal(await stored(), secret);
  });
}

// Every change below is stopped on the way by the database. Nothing may be half done after it.
for (const kind of ["staff", "citizen"] as const) {
  const sessions = `${kind}_sessions`;
  const base = kind === "staff" ? "/api/auth/2fa" : "/api/citizen/2fa";
  const newSession = kind === "staff" ? newStaffSession : newCitizenSession;
  const account = async (id: string) => {
    const { default: sql } = await loadOwner();
    const [row] = await sql`
      select totp_enabled_at is not null as is_on, cardinality(recovery_codes) as codes, totp_secret
      from ${sql(TABLES[kind])} where id = ${id}
    `;
    return row;
  };
  // an account with one backup code
  const withBackupCode = async () => {
    const { default: sql } = await loadOwner();
    const { hashRecoveryCode, newRecoveryCodes } = await import("../../src/server/security/recovery-codes");
    const user = await withTwoFactor(kind);
    const [backup] = newRecoveryCodes();
    await sql`update ${sql(TABLES[kind])} set recovery_codes = ${sql.array([hashRecoveryCode(backup)])} where id = ${user.id}`;
    return { ...user, backup };
  };

  test(`${kind}: a sign in that fails doesn't use up the backup code, but the try is counted`, async () => {
    const { default: sql } = await loadOwner();
    const user = await withBackupCode();
    const { cookie } = await passwordStep(kind, user.email);
    await refusing(`insert on ${sessions}`, `new.user_id = '${user.id}'`, async () => {
      const failed = await sendCode(kind, cookie, user.backup);
      assert.deepEqual([failed.status, failed.headers.getSetCookie().length], [500, 0]);
    });
    assert.equal((await account(user.id)).codes, 1);
    const [limit] = await sql`select attempts from staff_rate_limits where rate_key = ${`2fa-login:${kind}:${user.id}`}`;
    assert.equal(limit?.attempts, 1);

    const again = await sendCode(kind, cookie, user.backup);
    assert.ok(opensSession(again.headers), again.text);
    assert.equal((await account(user.id)).codes, 0);
  });

  test(`${kind}: turning it on is all or nothing, so the backup codes are always shown`, async () => {
    const { decryptText } = await loadCrypto();
    const { hotp, timeStep } = await loadTotp();
    const user = kind === "staff" ? await newStaff("operator", PASSWORD) : await newCitizen(PASSWORD);
    const [here, elsewhere] = [await newSession(user.id), await newSession(user.id)];
    assert.equal((await call(`${base}/setup`, { body: { password: PASSWORD }, cookie: here.cookie })).status, 200);
    const secret = Buffer.from(decryptText((await account(user.id)).totp_secret, `${kind}:${user.id}:totp`), "hex");
    const confirm = () => call(`${base}/confirm`, { body: { code: hotp(secret, timeStep()) }, cookie: here.cookie });

    await refusing(`delete on ${sessions}`, `old.user_id = '${user.id}'`, async () => {
      assert.equal((await confirm()).status, 500);
    });
    assert.equal((await account(user.id)).is_on, false);

    const done = await confirm();
    assert.equal((done.data.codes as string[] | undefined)?.length, 10, done.text);
    assert.equal((await call(`${base}/setup`, { body: { password: PASSWORD }, cookie: elsewhere.cookie })).status, 401);
    // that answer could be lost on the way: the next try says it is on and how to get new codes
    const late = await confirm();
    assert.equal(late.status, 409);
    assert.match(String(late.data.error), /deja activă.*codurile de rezervă/);
  });

  test(`${kind}: turning it off is all or nothing too`, async () => {
    const user = await withBackupCode();
    const { cookie } = await newSession(user.id);
    const disable = () => call(`${base}/disable`, { body: { password: PASSWORD, code: user.backup }, cookie });
    await refusing(`update on ${TABLES[kind]}`, `old.id = '${user.id}' and new.totp_enabled_at is null`, async () => {
      assert.equal((await disable()).status, 500);
    });
    const kept = await account(user.id);
    assert.deepEqual([kept.is_on, kept.codes], [true, 1]);
    assert.equal((await disable()).status, 200);
    assert.equal((await account(user.id)).is_on, false);
    assert.equal((await disable()).status, 409, "already off, not a wrong code");
  });
}

test("somebody who has to change the password first can't touch two-step sign in", async () => {
  const { default: sql } = await loadOwner();
  const user = await newStaff("operator", PASSWORD);
  const { cookie } = await newStaffSession(user.id);
  await sql`update staff_users set force_password_reset = true where id = ${user.id}`;
  assert.equal((await call("/api/auth/2fa/setup", { body: { password: PASSWORD }, cookie })).status, 401);
});
