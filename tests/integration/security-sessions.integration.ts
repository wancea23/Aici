import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { hash } from "@node-rs/argon2";
import {
  BASE_URL, PASSWORD, call, citizenCookie, loadCrypto, loadOwner, loadTokens, newCitizen, newCitizenSession, newStaff, newStaffSession, refusing, staffCookie, testIp, waitForBlocked, whileSaving,
} from "./security-helpers";

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

// What a browser gets: the cookie's name, value and every attribute, in lower case.
function readCookie(headers: Headers, part: string) {
  const line = headers.getSetCookie().find((c) => c.split("=")[0].includes(part) && !/max-age=0/i.test(c));
  assert.ok(line, `a cookie named *${part}* must be set`);
  const [pair, ...attributes] = line.split(";").map((x) => x.trim());
  const name = pair.slice(0, pair.indexOf("="));
  return { name, value: pair.slice(name.length + 1), attributes: attributes.map((a) => a.toLowerCase()) };
}

test("every sign in cookie is __Host-, HttpOnly, Secure and SameSite", async () => {
  const { default: sql } = await loadOwner();
  const staff = await newStaff("operator", PASSWORD);
  const citizen = await newCitizen(PASSWORD);
  const staffLogin = () => call("/api/auth/login", { body: { email: staff.email, password: PASSWORD } });

  const cookies = [
    { ...readCookie((await staffLogin()).headers, "aici_session"), sameSite: "samesite=lax" },
    {
      ...readCookie((await call("/api/citizen/login", { body: { email: citizen.email, password: PASSWORD } })).headers, "aici_citizen"),
      sameSite: "samesite=lax",
    },
    { ...readCookie((await call("/api/citizen/oauth/google")).headers, "aici_oauth_state"), sameSite: "samesite=lax" },
  ];
  // with two-step sign in on, the password gives only the cookie for the second step
  await sql`update staff_users set totp_enabled_at = now(), totp_secret = 'x' where id = ${staff.id}`;
  cookies.push({ ...readCookie((await staffLogin()).headers, "aici_2fa_staff"), sameSite: "samesite=strict" });
  // Lax for citizens: they can also get here on the way back from Google, and a browser leaves a
  // Strict cookie out of that page load, so the code form would never appear
  await sql`update citizen_users set totp_enabled_at = now(), totp_secret = 'x' where id = ${citizen.id}`;
  const halfway = await call("/api/citizen/login", { body: { email: citizen.email, password: PASSWORD } });
  cookies.push({ ...readCookie(halfway.headers, "aici_2fa_citizen"), sameSite: "samesite=lax" });

  for (const { name, attributes, sameSite } of cookies) {
    // __Host-: the browser takes it only over HTTPS, for this exact host and the whole site
    assert.ok(name.startsWith("__Host-"), `${name} must carry the __Host- prefix in production`);
    for (const wanted of ["httponly", "secure", "path=/", sameSite]) assert.ok(attributes.includes(wanted), `${name} without ${wanted}`);
    assert.ok(!attributes.some((a) => a.startsWith("domain=")), `${name} must not name a domain`);
  }
});

test("the database holds only the hash of a session, with the promised lifetimes", async () => {
  const { default: sql } = await loadOwner();
  const { sha256 } = await loadTokens();
  const staff = await newStaff("operator", PASSWORD);
  const citizen = await newCitizen(PASSWORD);

  const s = readCookie((await call("/api/auth/login", { body: { email: staff.email, password: PASSWORD } })).headers, "aici_session");
  const c = readCookie((await call("/api/citizen/login", { body: { email: citizen.email, password: PASSWORD } })).headers, "aici_citizen");
  const lifetimes = sql`round(extract(epoch from idle_expires_at - created_at) / 60)::int as idle,
                        round(extract(epoch from expires_at - created_at) / 60)::int as total`;
  const [staffRow] = await sql`select token_hash, ${lifetimes} from staff_sessions where user_id = ${staff.id}`;
  const [citizenRow] = await sql`select token_hash, ${lifetimes} from citizen_sessions where user_id = ${citizen.id}`;

  assert.deepEqual([staffRow.token_hash, staffRow.idle, staffRow.total], [sha256(s.value), 30, 12 * 60]);
  assert.deepEqual([citizenRow.token_hash, citizenRow.idle, citizenRow.total], [sha256(c.value), 60, 30 * 24 * 60]);
  // the hash itself, read from a stolen database, is no key
  assert.equal((await call("/api/reports", { cookie: staffCookie(staffRow.token_hash) })).status, 401);
});

test("a session past its idle or its total limit no longer works, for staff and for citizens", async () => {
  const { default: sql } = await loadOwner();
  const staff = await newStaff();
  const citizen = await newCitizen();

  for (const column of ["idle_expires_at", "expires_at"]) {
    const s = await newStaffSession(staff.id);
    const c = await newCitizenSession(citizen.id);
    assert.equal((await call("/api/reports", { cookie: s.cookie })).status, 200);
    assert.equal((await call("/profile", { cookie: c.cookie })).status, 200);

    await sql`update staff_sessions set ${sql(column)} = now() - interval '1 second' where token_hash = ${s.hash}`;
    await sql`update citizen_sessions set ${sql(column)} = now() - interval '1 second' where token_hash = ${c.hash}`;
    assert.equal((await call("/api/reports", { cookie: s.cookie })).status, 401, `staff, ${column}`);
    assert.equal((await call("/profile", { cookie: c.cookie })).status, 307, `citizen, ${column}`);
    assert.equal((await call("/api/citizen/export", { cookie: c.cookie })).status, 401, `citizen export, ${column}`);
  }
});

test("signing out ends the session on the server, not only the cookie", async () => {
  const staff = await newStaffSession((await newStaff()).id);
  const citizen = await newCitizenSession((await newCitizen()).id);
  assert.equal((await call("/api/auth/logout", { body: {}, cookie: staff.cookie })).status, 200);
  assert.equal((await call("/api/citizen/logout", { body: {}, cookie: citizen.cookie })).status, 200);
  // a copy of the cookie taken before
  assert.equal((await call("/api/reports", { cookie: staff.cookie })).status, 401);
  assert.equal((await call("/profile", { cookie: citizen.cookie })).status, 307);
});

test("admin actions sign the person out", async () => {
  const { default: sql } = await loadOwner();
  const admin = await newStaffSession((await newStaff("admin")).id);
  for (const body of [{ action: "deactivate" }, { action: "role", role: "operator" }, { action: "force_reset" }, { action: "reset_2fa" }]) {
    const user = await newStaff("admin");
    await newStaffSession(user.id);
    assert.equal((await call(`/api/admin/staff/${user.id}`, { body, cookie: admin.cookie })).status, 200);
    const left = await sql`select id from staff_sessions where user_id = ${user.id}`;
    assert.equal(left.length, 0, body.action);
  }
});

test("staff change their password only with the current one, and other devices are signed out", async () => {
  const { default: sql } = await loadOwner();
  const user = await newStaff("operator", PASSWORD);
  const here = await newStaffSession(user.id);
  const elsewhere = await newStaffSession(user.id);
  const fresh = `parola noua ${here.hash.slice(0, 24)}`;
  const hashNow = async () => (await sql`select password_hash from staff_users where id = ${user.id}`)[0].password_hash;
  const before = await hashNow();

  const wrong = await call("/api/auth/password", { body: { current: "gresita", password: fresh }, cookie: here.cookie });
  assert.equal(wrong.status, 400);
  assert.equal(await hashNow(), before, "a wrong current password changes nothing");

  // The new password is looked up at Have I Been Pwned, so this step needs the internet.
  const res = await call("/api/auth/password", { body: { current: PASSWORD, password: fresh }, cookie: here.cookie });
  assert.equal(res.status, 200, res.text);
  assert.notEqual(await hashNow(), before);
  for (const old of [here, elsewhere]) assert.equal((await call("/api/reports", { cookie: old.cookie })).status, 401);
  const renewed = readCookie(res.headers, "aici_session");
  assert.equal((await call("/api/reports", { cookie: staffCookie(renewed.value) })).status, 200, "this device goes on with a new token");
});

test("a staff password change that fails on the way changes nothing, and works the second time", async () => {
  const { default: sql } = await loadOwner();
  const user = await newStaff("operator", PASSWORD);
  const here = await newStaffSession(user.id);
  const elsewhere = await newStaffSession(user.id);
  const change = () =>
    call("/api/auth/password", { body: { current: PASSWORD, password: `parola noua ${here.hash.slice(0, 24)}` }, cookie: here.cookie });
  const hashNow = async () => (await sql`select password_hash from staff_users where id = ${user.id}`)[0].password_hash;
  const before = await hashNow();

  await refusing("insert on staff_sessions", `new.user_id = '${user.id}'`, async () => {
    const res = await change();
    assert.equal(res.status, 500);
    assert.equal(res.headers.getSetCookie().length, 0, "the browser keeps the cookie that still works");
  });
  assert.equal(await hashNow(), before, "the old password stays");
  for (const old of [here, elsewhere]) assert.equal((await call("/api/reports", { cookie: old.cookie })).status, 200);

  const again = await change();
  assert.equal(again.status, 200, again.text);
  const lines = await sql`select id from staff_audit_log where actor_id = ${user.id} and action = 'auth.password.changed' and status = 'success'`;
  assert.equal(lines.length, 1, "one change, one line in the log");
});

// The password is right when it is checked, but the account changes before the session is saved.
const loadStaff = () => import("../../src/features/staff/accounts");
const loadCitizens = () => import("../../src/features/citizens/accounts");
type Kind = "staff" | "citizen";
const LOGIN = { staff: "/api/auth/login", citizen: "/api/citizen/login" };
const newUser = (kind: Kind) => (kind === "staff" ? newStaff("operator", PASSWORD) : newCitizen(PASSWORD));
const login = (kind: Kind, email: string, password = PASSWORD) => call(LOGIN[kind], { body: { email, password } });

// A reset link that was already opened, ready to save the new password.
async function openReset(kind: Kind, user: { id: string; email: string }) {
  if (kind === "citizen") {
    const { createPasswordReset, findPasswordReset, redeemPasswordReset } = await loadCitizens();
    const reset = await findPasswordReset(await createPasswordReset(user.id));
    return () => redeemPasswordReset(reset!, "hash-after-reset");
  }
  const { createResetLink, findToken, redeemReset } = await loadStaff();
  const link = await findToken(await createResetLink(user.id, user.email, (await newStaff("admin")).id), "password_reset");
  return () => redeemReset(link!.id, user.id, "hash-after-reset");
}

// Sessions and sign ins waiting for a code.
async function openDoors(kind: Kind, id: string) {
  const { default: sql } = await loadOwner();
  const rows = await sql`
    select 1 from ${sql(`${kind}_sessions`)} where user_id = ${id}
    union all select 1 from login_challenges where account_type = ${kind} and user_id = ${id}
  `;
  return rows.length;
}

for (const kind of ["staff", "citizen"] as const) {
  test(`${kind}: the old password opens nothing while a reset is being saved`, async () => {
    const { default: sql } = await loadOwner();
    const { emailIndex } = await loadCrypto();
    const { sha256 } = await loadTokens();
    const wrong = await login(kind, (await newUser(kind)).email, "gresita");
    // what an earlier version with weaker settings saved, a sign in replaces it with a new hash
    const pepper = Buffer.from(process.env.STAFF_PASSWORD_PEPPER!, "hex");
    const olderHash = await hash(createHmac("sha256", pepper).update(PASSWORD.normalize("NFKC")).digest("base64"), {
      algorithm: 2, memoryCost: 8192, timeCost: 2, parallelism: 1,
    });

    for (const variant of ["password only", "two-step sign in", "older hash"]) {
      const user = await newUser(kind);
      const table = `${kind}_users`;
      if (variant === "two-step sign in") await sql`update ${sql(table)} set totp_enabled_at = now(), totp_secret = 'x' where id = ${user.id}`;
      if (variant === "older hash") await sql`update ${sql(table)} set password_hash = ${olderHash} where id = ${user.id}`;

      const [saved, res] = await whileSaving(table, user.id, await openReset(kind, user), () => login(kind, user.email));
      assert.equal(saved, true, variant);
      assert.equal(await openDoors(kind, user.id), 0, `${variant}: nothing opened with the old password outlives the reset`);
      const [{ password_hash }] = await sql`select password_hash from ${sql(table)} where id = ${user.id}`;
      assert.equal(password_hash, "hash-after-reset", `${variant}: the new password stays`);

      // and it looks like any other wrong password, also to the limit
      assert.deepEqual([res.status, res.text, res.headers.getSetCookie()], [401, wrong.text, []], variant);
      const key = kind === "staff" ? sha256(user.email) : emailIndex(user.email);
      const counted = await sql`select attempts from staff_rate_limits where rate_key like ${`%${key}`}`;
      assert.deepEqual(counted.map((row) => row.attempts), [1, 1], `${variant}: for the account and for the address`);
    }

    // an older hash that nobody changes meanwhile is still replaced, and the password works on
    const user = await newUser(kind);
    await sql`update ${sql(`${kind}_users`)} set password_hash = ${olderHash} where id = ${user.id}`;
    assert.equal((await login(kind, user.email)).status, 200);
    const [{ password_hash }] = await sql`select password_hash from ${sql(`${kind}_users`)} where id = ${user.id}`;
    assert.match(password_hash, /m=19456,/);
    assert.equal((await login(kind, user.email)).status, 200);
  });
}

test("a sign in while the account is turned off leaves nothing open for when it is turned on again", async () => {
  const { applyStaffAction } = await loadStaff();
  const user = await newUser("staff");
  const [, res] = await whileSaving("staff_users", user.id, () => applyStaffAction(user.id, "deactivate"), () => login("staff", user.email));
  assert.deepEqual([res.status, res.headers.getSetCookie()], [401, []]);
  await applyStaffAction(user.id, "reactivate");
  assert.equal(await openDoors("staff", user.id), 0);
});

test("a staff password change with the old password can't replace a reset that is being saved", async () => {
  const { default: sql } = await loadOwner();
  const user = await newUser("staff");
  const { cookie, hash: seed } = await newStaffSession(user.id);
  const [saved, res] = await whileSaving("staff_users", user.id, await openReset("staff", user), () =>
    call("/api/auth/password", { body: { current: PASSWORD, password: `parola noua ${seed.slice(0, 24)}` }, cookie }));
  assert.equal(saved, true);
  assert.deepEqual([res.status, res.headers.getSetCookie()], [401, []], res.text);
  const [{ password_hash }] = await sql`select password_hash from staff_users where id = ${user.id}`;
  assert.equal(password_hash, "hash-after-reset");
  assert.equal(await openDoors("staff", user.id), 0);
});

test("a refused staff password change leaves a reset link from an admin alone", async () => {
  const { applyStaffAction, createResetLink, findToken } = await loadStaff();
  const user = await newUser("staff");
  const { cookie, hash: seed } = await newStaffSession(user.id);
  const link = await createResetLink(user.id, user.email, (await newStaff("admin")).id);
  const [, res] = await whileSaving("staff_users", user.id, () => applyStaffAction(user.id, "deactivate"), () =>
    call("/api/auth/password", { body: { current: PASSWORD, password: `parola noua ${seed.slice(0, 24)}` }, cookie }));
  assert.equal(res.status, 401, res.text);
  assert.ok(await findToken(link, "password_reset"), "the link still works when the account is turned on again");
});

// A log line, a report or a session only points at an account. That must not hold up a sign in.
test("signing in and admin actions don't wait for a row that only points at the account", async () => {
  const { default: sql } = await loadOwner();
  const { applyStaffAction } = await loadStaff();
  const admin = await newStaff("admin", PASSWORD);
  const other = await newStaff("admin");
  const citizen = await newUser("citizen");
  const requests: [string, () => Promise<unknown>][] = [
    ["staff sign in", () => login("staff", admin.email)],
    ["citizen sign in", () => login("citizen", citizen.email)],
    ["another admin is turned off", () => applyStaffAction(other.id, "deactivate")],
  ];
  for (const [name, send] of requests) {
    await sql.begin(async (tx) => {
      await tx`insert into staff_audit_log (actor_id, action, status) values (${admin.id}, 'test.line', 'success')`;
      await tx`insert into citizen_password_resets (user_id, token_hash, expires_at) values (${citizen.id}, ${`test-${name}`}, now())`;
      let answered = false;
      const sent = send().finally(() => { answered = true; });
      await waitForBlocked(1, () => answered);
      assert.ok(answered, `${name} waits`);
      await sent;
      await tx`delete from citizen_password_resets where user_id = ${citizen.id}`;
    });
  }
});

test("after signing in the visitor stays on this site", async () => {
  const staff = await newStaff("operator", PASSWORD);
  const citizen = await newCitizen(PASSWORD);
  for (const next of ["https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example"]) {
    const s = await call("/api/auth/login", { body: { email: staff.email, password: PASSWORD, next } });
    const c = await call("/api/citizen/login", { body: { email: citizen.email, password: PASSWORD, next } });
    assert.equal(s.data.next, "/dashboard", JSON.stringify(next));
    assert.equal(c.data.next, "/", JSON.stringify(next));
  }
  const signedIn = await newCitizenSession(citizen.id);
  const page = await call(`/sign-in?next=${encodeURIComponent("//evil.example")}`, { cookie: citizenCookie(signedIn.token) });
  assert.equal(new URL(page.location, BASE_URL).host, new URL(BASE_URL).host);
});

test("a wrong password, an unknown address and a turned off account get the same answer", async () => {
  const { default: sql } = await loadOwner();
  const staff = await newStaff("operator", PASSWORD);
  const off = await newStaff("operator", PASSWORD);
  await sql`update staff_users set is_active = false where id = ${off.id}`;
  const citizen = await newCitizen(PASSWORD);
  const social = await newCitizen();
  const ip = testIp();
  const answer = async (path: string, email: string, password: string) => {
    const res = await call(path, { body: { email, password }, ip });
    return `${res.status} ${res.text}`;
  };

  const staffWrong = await answer("/api/auth/login", staff.email, "gresita");
  assert.match(staffWrong, /^401 /);
  assert.equal(await answer("/api/auth/login", `no-${staff.email}`, "gresita"), staffWrong);
  assert.equal(await answer("/api/auth/login", off.email, PASSWORD), staffWrong, "even with the right password");

  const citizenWrong = await answer("/api/citizen/login", citizen.email, "gresita");
  assert.match(citizenWrong, /^401 /);
  assert.equal(await answer("/api/citizen/login", `no-${citizen.email}`, "gresita"), citizenWrong);
  assert.equal(await answer("/api/citizen/login", social.email, "gresita"), citizenWrong, "an account without a password");
});
