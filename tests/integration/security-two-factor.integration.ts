import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  PASSWORD, call, loadCrypto, loadOwner, loadTokens, newCitizen, newCitizenSession, newStaff, newStaffSession, refusing, waitForBlocked, whileSaving,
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

// A step started with the old password or the old rights must not become a session after the change.
test("the step between password and code ends when the account changes", async () => {
  const { default: sql } = await loadOwner();
  const { createResetLink, findToken, redeemReset } = await import("../../src/features/staff/accounts");
  const { createPasswordReset, findPasswordReset, redeemPasswordReset } = await import("../../src/features/citizens/accounts");
  const admin = await newStaff("admin");
  const { cookie: adminCookie } = await newStaffSession(admin.id);
  const act = async (id: string, body: object) =>
    assert.equal((await call(`/api/admin/staff/${id}`, { body, cookie: adminCookie })).status, 200);

  type Change = (user: { id: string; email: string }) => Promise<unknown>;
  const changes: [string, Kind, Change][] = [
    ["citizen reset", "citizen", async (user) => redeemPasswordReset((await findPasswordReset(await createPasswordReset(user.id)))!, "hash")],
    ["staff reset", "staff", async (user) => {
      const link = await findToken(await createResetLink(user.id, user.email, admin.id), "password_reset");
      return redeemReset(link!.id, user.id, "hash");
    }],
    ["staff password change", "staff", async (user) => {
      const { cookie, hash } = await newStaffSession(user.id);
      const res = await call("/api/auth/password", { body: { current: PASSWORD, password: `parola noua ${hash.slice(0, 24)}` }, cookie });
      assert.equal(res.status, 200, res.text);
    }],
    ["turned off and on again", "staff", async (user) => {
      await act(user.id, { action: "deactivate" });
      await act(user.id, { action: "reactivate" });
    }],
    ["must change the password", "staff", (user) => act(user.id, { action: "force_reset" })],
    ["other role", "staff", (user) => act(user.id, { action: "role", role: "admin" })],
    ["two-step sign in taken off", "staff", (user) => act(user.id, { action: "reset_2fa" })],
  ];
  for (const [name, kind, change] of changes) {
    const user = await withTwoFactor(kind);
    const { cookie } = await passwordStep(kind, user.email);
    await change(user);
    assert.equal((await sql`select id from login_challenges where user_id = ${user.id}`).length, 0, name);
    const res = await sendCode(kind, cookie, await user.code());
    assert.deepEqual([res.status, res.data.restart, opensSession(res.headers)], [401, true, false], name);
  }
});

// An account with the app already set up: confirm() sends the first code, which turns it on.
async function readyToTurnOn(kind: Kind) {
  const { default: sql } = await loadOwner();
  const { decryptText } = await loadCrypto();
  const { hotp, timeStep } = await loadTotp();
  const user = kind === "staff" ? await newStaff("operator", PASSWORD) : await newCitizen(PASSWORD);
  const { cookie } = await (kind === "staff" ? newStaffSession : newCitizenSession)(user.id);
  const base = kind === "staff" ? "/api/auth/2fa" : "/api/citizen/2fa";
  assert.equal((await call(`${base}/setup`, { body: { password: PASSWORD }, cookie })).status, 200);
  const [{ totp_secret }] = await sql`select totp_secret from ${sql(TABLES[kind])} where id = ${user.id}`;
  const code = hotp(Buffer.from(decryptText(totp_secret, `${kind}:${user.id}:totp`), "hex"), timeStep());
  return { user, cookie, confirm: () => call(`${base}/confirm`, { body: { code }, cookie }) };
}

for (const kind of ["staff", "citizen"] as const) {
  test(`${kind}: a sign in while two-step sign in is being turned on is asked for the code too`, async () => {
    const { user, confirm } = await readyToTurnOn(kind);
    const [on, res] = await whileSaving(TABLES[kind], user.id, confirm, () =>
      call(PATHS[kind], { body: { email: user.email, password: PASSWORD } }));
    assert.equal(on.status, 200, on.text);
    assert.deepEqual([res.status, res.data.twoFactor, opensSession(res.headers)], [200, true, false], res.text);
  });
}

test("a device signed out by turning it on can't finish a password change it already sent", async () => {
  const { default: sql } = await loadOwner();
  const { user, cookie, confirm } = await readyToTurnOn("staff");
  const elsewhere = await newStaffSession(user.id);
  const hashNow = async () => (await sql`select password_hash from staff_users where id = ${user.id}`)[0].password_hash;
  const before = await hashNow();
  const [on, res] = await whileSaving("staff_users", user.id, confirm, () =>
    call("/api/auth/password", { body: { current: PASSWORD, password: `parola noua ${elsewhere.hash.slice(0, 24)}` }, cookie: elsewhere.cookie }));
  assert.equal(on.status, 200, on.text);
  assert.deepEqual([res.status, opensSession(res.headers)], [401, false], res.text);
  assert.equal(await hashNow(), before);
  assert.equal((await call("/api/reports", { cookie })).status, 200, "the owner stays signed in");
});

// The test holds the account until both wait for it, first the sign in and then the deletion.
for (const step of ["password", "code"] as const) {
  test(`sending the ${step} while the account is being deleted: both requests finish and no step is left`, async () => {
    const { default: sql } = await loadOwner();
    const { deleteCitizenAccount } = await import("../../src/features/citizens/personal-data");
    const user = await withTwoFactor("citizen");
    const { cookie } = await passwordStep("citizen", user.email);
    const code = await user.code();
    const sent = await sql.begin(async (tx) => {
      await tx`select 1 from citizen_users where id = ${user.id} for update`;
      const signIn = step === "code"
        ? sendCode("citizen", cookie, code)
        : call(PATHS.citizen, { body: { email: user.email, password: PASSWORD } });
      await waitForBlocked(1);
      const deletion = deleteCitizenAccount(user.id, user.email).then(() => "deleted", (err: Error) => err.message);
      await waitForBlocked(2);
      return { signIn, deletion };
    });
    assert.deepEqual([(await sent.signIn).status, await sent.deletion], [200, "deleted"]);
    assert.equal((await sql`select id from login_challenges where user_id = ${user.id}`).length, 0, "a step without an account");
  });
}

test("clearing out expired steps never waits for another account", async () => {
  const { default: sql } = await loadOwner();
  const [user, other] = [await withTwoFactor("citizen"), await withTwoFactor("staff")];
  await passwordStep("staff", other.email);
  await sql`update login_challenges set expires_at = now() - interval '1 second' where user_id = ${other.id}`;
  await sql.begin(async (tx) => {
    await tx`select 1 from login_challenges where user_id = ${other.id} for update`;
    let answered = false;
    const signIn = passwordStep("citizen", user.email).finally(() => { answered = true; });
    await waitForBlocked(1, () => answered);
    assert.ok(answered, "the sign in waits for a row of somebody else");
    await signIn;
  });
});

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
    await sql`update ${sql(TABLES[kind])} set recovery_codes = ${[hashRecoveryCode(backup)]}::text[] where id = ${user.id}`;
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

  test(`${kind}: a code sent while the step is being ended isn't used up, and the tries stay counted`, async () => {
    const { default: sql } = await loadOwner();
    const user = await withBackupCode();
    const { cookie } = await passwordStep(kind, user.email);
    assert.equal((await sendCode(kind, cookie, "wrong")).status, 401);
    // what a reset, an admin or a second request that was faster does
    const endStep = () => sql.begin(async (tx) => {
      await tx`update ${sql(TABLES[kind])} set updated_at = now() where id = ${user.id}`;
      await tx`delete from login_challenges where user_id = ${user.id}`;
    });
    const [, res] = await whileSaving(TABLES[kind], user.id, endStep, () => sendCode(kind, cookie, user.backup));
    assert.deepEqual([res.status, res.data.restart, opensSession(res.headers)], [401, true, false], res.text);
    assert.equal((await account(user.id)).codes, 1, "nobody was signed in, so the backup code still works");
    const [limit] = await sql`select attempts from staff_rate_limits where rate_key = ${`2fa-login:${kind}:${user.id}`}`;
    assert.equal(limit?.attempts, 2);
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
