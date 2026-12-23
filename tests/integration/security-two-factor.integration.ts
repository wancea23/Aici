import { after, test } from "node:test";
import assert from "node:assert/strict";
import { PASSWORD, call, loadCrypto, loadOwner, loadTokens, newCitizen, newCitizenSession, newStaff, newStaffSession } from "./security-helpers";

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

test("somebody who has to change the password first can't touch two-step sign in", async () => {
  const { default: sql } = await loadOwner();
  const user = await newStaff("operator", PASSWORD);
  const { cookie } = await newStaffSession(user.id);
  await sql`update staff_users set force_password_reset = true where id = ${user.id}`;
  assert.equal((await call("/api/auth/2fa/setup", { body: { password: PASSWORD }, cookie })).status, 401);
});
