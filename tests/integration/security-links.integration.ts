import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BASE_URL, PASSWORD, call, loadOwner, newCitizen, newCitizenSession, newStaff, newStaffSession } from "./security-helpers";

// The links that go out by email or from an admin: confirm an address, choose a new password,
// accept an invitation. Whoever holds one gets an account, so each works once and not for long.
const loadCitizens = () => import("../../src/features/citizens/accounts");
const loadStaff = () => import("../../src/features/staff/accounts");

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

// Minutes until the newest row of a table runs out.
async function minutesLeft(table: string) {
  const { default: sql } = await loadOwner();
  const [row] = await sql`
    select round(extract(epoch from expires_at - created_at) / 60)::int as minutes
    from ${sql(table)} order by created_at desc limit 1
  `;
  return row.minutes;
}

test("citizen reset link: 15 minutes, once, only the newest, and it signs every device out", async () => {
  const { default: sql } = await loadOwner();
  const { createPasswordReset, findPasswordReset, redeemPasswordReset } = await loadCitizens();
  const { id } = await newCitizen(PASSWORD);
  const hashNow = async () => (await sql`select password_hash from citizen_users where id = ${id}`)[0].password_hash;
  await newCitizenSession(id);

  const older = await createPasswordReset(id);
  const token = await createPasswordReset(id);
  assert.equal(await minutesLeft("citizen_password_resets"), 15);
  assert.equal(await findPasswordReset(older), null, "a newer link turns the older one off");

  // two tabs open the same link, the second one comes too late
  const first = await findPasswordReset(token);
  const second = await findPasswordReset(token);
  assert.ok(first && second);
  assert.equal(await redeemPasswordReset(first, "hash-one"), true);
  assert.equal(await redeemPasswordReset(second, "hash-two"), false);
  assert.equal(await hashNow(), "hash-one");
  assert.equal(await findPasswordReset(token), null);
  assert.equal((await sql`select id from citizen_sessions where user_id = ${id}`).length, 0, "old sessions end with the old password");

  const late = await createPasswordReset(id);
  const looked = await findPasswordReset(late);
  await sql`update citizen_password_resets set expires_at = now() - interval '1 second' where user_id = ${id}`;
  assert.equal(await findPasswordReset(late), null, "an expired link is not found");
  assert.equal(await redeemPasswordReset(looked!, "hash-three"), false, "nor used, if it ran out while the form was open");
  assert.equal((await call("/api/citizen/reset", { body: { token: late, password: "Parola!Noua#77" } })).status, 400);
  assert.equal(await hashNow(), "hash-one");
});

test("sign up link: 24 hours, once", async () => {
  const { default: sql } = await loadOwner();
  const { completeSignup, createSignup, findSignup } = await loadCitizens();
  const email = `sec-signup-${randomUUID().slice(0, 8)}@example.test`;

  const token = await createSignup(email, "hash");
  assert.equal(await minutesLeft("citizen_signups"), 24 * 60);
  const signup = await findSignup(token);
  assert.equal(signup?.email, email);
  assert.ok(typeof (await completeSignup(signup!)) === "object");
  assert.equal(await findSignup(token), null);
  assert.equal(await completeSignup(signup!), "used");

  const other = `sec-signup-${randomUUID().slice(0, 8)}@example.test`;
  const late = await createSignup(other, "hash");
  const looked = await findSignup(late);
  await sql`update citizen_signups set expires_at = now() - interval '1 second' where id = ${looked!.id}`;
  assert.equal(await findSignup(late), null);
  assert.equal(await completeSignup(looked!), "used");
  assert.equal((await call("/api/citizen/verify", { body: { token: late } })).status, 400);
});

test("staff links: 48 hours and 15 minutes, once, each only for its own purpose", async () => {
  const { default: sql } = await loadOwner();
  const { acceptInvite, createInvite, createResetLink, findToken, redeemReset } = await loadStaff();
  const admin = await newStaff("admin");
  const user = await newStaff("operator", PASSWORD);
  await newStaffSession(user.id);

  const email = `sec-invite-${randomUUID().slice(0, 8)}@example.test`;
  const older = await createInvite(email, "admin", admin.id);
  const invite = await createInvite(email, "operator", admin.id);
  assert.equal(await minutesLeft("staff_credential_tokens"), 48 * 60);
  assert.equal(await findToken(older, "invite"), null, "a newer invitation turns the older one off");
  assert.equal(await findToken(invite, "password_reset"), null, "an invitation resets no password");
  const found = await findToken(invite, "invite");
  assert.equal(found?.role, "operator");
  assert.ok(typeof (await acceptInvite(found!.id, email, "operator", "hash")) === "object");
  assert.equal(await acceptInvite(found!.id, `2-${email}`, "admin", "hash"), "used");
  assert.equal(await findToken(invite, "invite"), null);

  const reset = await createResetLink(user.id, user.email, admin.id);
  assert.equal(await minutesLeft("staff_credential_tokens"), 15);
  assert.equal(await findToken(reset, "invite"), null);
  const link = await findToken(reset, "password_reset");
  assert.equal(await redeemReset(link!.id, user.id, "hash-one"), true);
  assert.equal(await redeemReset(link!.id, user.id, "hash-two"), false);
  assert.equal((await sql`select id from staff_sessions where user_id = ${user.id}`).length, 0, "signed out everywhere");

  const lateReset = await createResetLink(user.id, user.email, admin.id);
  const lateInvite = await createInvite(`3-${email}`, "admin", admin.id);
  const looked = await findToken(lateReset, "password_reset");
  const lookedInvite = await findToken(lateInvite, "invite");
  await sql`update staff_credential_tokens set expires_at = now() - interval '1 second' where consumed_at is null`;
  assert.equal(await findToken(lateReset, "password_reset"), null);
  assert.equal(await findToken(lateInvite, "invite"), null);
  assert.equal(await redeemReset(looked!.id, user.id, "hash-three"), false);
  assert.equal(await acceptInvite(lookedInvite!.id, `3-${email}`, "admin", "hash"), "used");
  const [{ password_hash }] = await sql`select password_hash from staff_users where id = ${user.id}`;
  assert.equal(password_hash, "hash-one");
});

test("a staff member who changes the password also turns off a reset link made before", async () => {
  const { createResetLink } = await loadStaff();
  const admin = await newStaff("admin");
  const user = await newStaff("operator", PASSWORD);
  const { cookie } = await newStaffSession(user.id);
  const token = await createResetLink(user.id, user.email, admin.id);

  assert.equal((await call("/api/auth/password", { body: { current: PASSWORD, password: `${PASSWORD} 2` }, cookie })).status, 200);
  const late = await call("/api/auth/reset", { body: { token, password: `${PASSWORD} 3` } });
  assert.equal(late.status, 400, "whoever holds the old link gets nothing");
});

test("the links an admin passes on start from APP_URL, and the login page says what was done", async () => {
  const admin = await newStaffSession((await newStaff("admin")).id);
  const user = await newStaff("operator", PASSWORD);
  const email = `sec-invite-${randomUUID().slice(0, 8)}@example.test`;
  const origin = new URL(process.env.APP_URL ?? BASE_URL).origin;

  const invite = await call("/api/admin/staff", { body: { email, role: "operator" }, cookie: admin.cookie });
  const reset = await call(`/api/admin/staff/${user.id}`, { body: { action: "reset_link" }, cookie: admin.cookie });
  for (const [res, path, api, text] of [
    [invite, "/invite", "/api/auth/invite", "Contul tău e gata."],
    [reset, "/reset-password", "/api/auth/reset", "Parola e schimbată."],
  ] as const) {
    const link = new URL(String(res.data.link));
    assert.equal(link.origin + link.pathname, origin + path);
    const used = await call(api, { body: { token: link.searchParams.get("token"), password: `${PASSWORD} 2` } });
    assert.equal(used.status, 200, used.text);
    assert.ok((await call(String(used.data.next))).text.includes(text), `${used.data.next} must say it`);
  }
  // the address only picks one of the texts, it never brings its own
  assert.ok(!(await call("/login?done=Suna+la+022")).text.includes("Suna la 022</p>"));
});

// Needs the internet: the server looks the password up at Have I Been Pwned. If the service is
// down the answer is 400 as well, so this can't fail for that reason.
test("a leaked password is refused on every form that sets one", async () => {
  const { createPasswordReset } = await loadCitizens();
  const { createInvite, createResetLink } = await loadStaff();
  const admin = await newStaff("admin");
  const staff = await newStaff("operator", PASSWORD);
  const session = await newStaffSession(staff.id);
  const citizen = await newCitizen(PASSWORD);
  const leaked = "correct horse battery staple";

  const attempts: [string, unknown, string?][] = [
    ["/api/auth/invite", { token: await createInvite(`sec-l-${staff.email}`, "operator", admin.id), password: leaked }],
    ["/api/auth/reset", { token: await createResetLink(staff.id, staff.email, admin.id), password: leaked }],
    ["/api/auth/password", { current: PASSWORD, password: leaked }, session.cookie],
    ["/api/citizen/reset", { token: await createPasswordReset(citizen.id), password: "Parola!1234" }],
  ];
  for (const [path, body, cookie] of attempts) {
    const res = await call(path, { body, cookie });
    assert.equal(res.status, 400, `${path} took a leaked password`);
    assert.match(String(res.data.error), /scurgeri de date|Nu am putut verifica/, path);
  }
});
