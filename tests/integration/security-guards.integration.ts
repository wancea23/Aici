import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { call, citizenCookie, loadOwner, loadTokens, newCitizen, newCitizenSession, newReport, newStaff, newStaffSession, staffCookie } from "./security-helpers";

let operator: { id: string; cookie: string };
let admin: { id: string; cookie: string };

before(async () => {
  const op = await newStaff("operator");
  const ad = await newStaff("admin");
  operator = { id: op.id, cookie: (await newStaffSession(op.id)).cookie };
  admin = { id: ad.id, cookie: (await newStaffSession(ad.id)).cookie };
});

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

const staffPages = ["/dashboard", "/reports", "/admin", "/account", "/account/password"];

// The proxy only looks whether a cookie is there. This sends one with a made up value, so what
// answers is the check inside each page and route.
test("a made up staff cookie opens no staff page and no staff route", async () => {
  const cookie = staffCookie((await loadTokens()).newToken().token);

  for (const path of staffPages) {
    const res = await call(path, { cookie });
    assert.equal(res.status, 307, `${path} must send a made up session to the login page`);
    assert.ok(res.location.includes("/login"), path);
    // A redirect still carries the empty shell around every page, about 20,000 characters. The
    // smallest of these pages has 27,000 when it is really shown.
    assert.ok(!res.text.includes("<main") && res.text.length < 24_000, `${path} must not render`);
    assert.ok((await call(path, { cookie: admin.cookie })).text.includes("<main"), `${path} has a <main> when it is shown`);
  }

  assert.equal((await call("/api/reports", { cookie })).status, 401, "the list of reports");
  const id = randomUUID();
  const routes: [string, string, unknown][] = [
    ["PATCH", `/api/reports/${id}/status`, { status: "rezolvat" }],
    ["POST", "/api/admin/staff", { email: `x-${id}@example.test`, role: "admin" }],
    ["POST", `/api/admin/staff/${id}`, { action: "deactivate" }],
    ["POST", "/api/auth/password", { current: "a", password: "b" }],
    ["POST", "/api/auth/2fa/setup", { password: "a" }],
    ["POST", "/api/auth/2fa/confirm", { code: "123456" }],
    ["POST", "/api/auth/2fa/disable", { password: "a", code: "123456" }],
  ];
  for (const [method, path, body] of routes) {
    assert.equal((await call(path, { method, body, cookie })).status, 401, `${method} ${path}`);
  }
});

test("a made up citizen cookie opens no citizen page and no citizen route", async () => {
  const cookie = citizenCookie((await loadTokens()).newToken().token);
  const profile = await call("/profile", { cookie });
  assert.equal(profile.status, 307);
  assert.ok(profile.location.includes("/sign-in"));
  assert.equal((await call("/api/citizen/export", { cookie })).status, 401);
  for (const [path, body] of [
    ["/api/citizen/delete", { password: "a", confirm: "STERGE" }],
    ["/api/citizen/oauth/unlink", { provider: "google" }],
    ["/api/citizen/2fa/setup", { password: "a" }],
    ["/api/citizen/2fa/confirm", { code: "123456" }],
    ["/api/citizen/2fa/disable", { password: "a", code: "123456" }],
  ] as const) {
    assert.equal((await call(path, { body, cookie })).status, 401, path);
  }
});

test("an operator can't do anything only an admin may", async () => {
  const { default: sql } = await loadOwner();
  const target = await newStaff("operator");
  const invited = `sec-invite-${randomUUID().slice(0, 8)}@example.test`;

  assert.equal((await call("/api/admin/staff", { body: { email: invited, role: "admin" }, cookie: operator.cookie })).status, 403);
  const [{ n }] = await sql`select count(*)::int as n from staff_credential_tokens where email = ${invited}`;
  assert.equal(n, 0, "no invitation may be created");

  for (const body of [
    { action: "deactivate" }, { action: "reactivate" }, { action: "role", role: "admin" },
    { action: "force_reset" }, { action: "reset_link" }, { action: "reset_2fa" },
  ]) {
    const res = await call(`/api/admin/staff/${target.id}`, { body, cookie: operator.cookie });
    assert.equal(res.status, 403, body.action);
    assert.equal(res.data.link, undefined);
  }
  assert.equal((await call("/admin", { cookie: operator.cookie })).status, 404, "the page looks like it doesn't exist");
  assert.equal((await call("/admin", { cookie: admin.cookie })).status, 200, "and works for an admin");
  // an admin can't change their own account here, so there is always one admin left
  assert.equal((await call(`/api/admin/staff/${admin.id}`, { body: { action: "deactivate" }, cookie: admin.cookie })).status, 400);
});

test("a citizen session is no staff session", async () => {
  const citizen = await newCitizen();
  const { token } = await newCitizenSession(citizen.id);
  // the same token under the staff cookie's name
  for (const cookie of [citizenCookie(token), staffCookie(token)]) {
    assert.notEqual((await call("/dashboard", { cookie })).status, 200);
    assert.notEqual((await call("/api/reports", { cookie })).status, 200);
  }
});

test("a turned off account and a forced password change take effect on the next request", async () => {
  const { default: sql } = await loadOwner();
  const user = await newStaff("operator");
  const { cookie } = await newStaffSession(user.id);
  assert.equal((await call("/api/reports", { cookie })).status, 200);

  await sql`update staff_users set force_password_reset = true where id = ${user.id}`;
  assert.equal((await call("/api/reports", { cookie })).status, 403);
  assert.ok((await call("/dashboard", { cookie })).location.endsWith("/account/password"));
  assert.equal((await call("/api/auth/2fa/setup", { body: { password: "a" }, cookie })).status, 401);

  await sql`update staff_users set force_password_reset = false, is_active = false where id = ${user.id}`;
  assert.equal((await call("/api/reports", { cookie })).status, 401);
  assert.equal((await call("/dashboard", { cookie })).status, 307);
});

test("the photo of a rejected report is only for staff and the citizen who sent it", async () => {
  const owner = await newCitizen();
  const other = await newCitizen();
  const report = await newReport(owner.id, "respins");
  const path = `/api/media/${report}`;
  const madeUp = staffCookie((await loadTokens()).newToken().token);

  assert.equal((await call(path)).status, 404, "anonymous");
  assert.equal((await call(path, { cookie: madeUp })).status, 404, "made up staff cookie");
  assert.equal((await call(path, { cookie: (await newCitizenSession(other.id)).cookie })).status, 404, "another citizen");

  const own = await call(path, { cookie: (await newCitizenSession(owner.id)).cookie });
  assert.equal(own.status, 200, "the owner");
  assert.match(own.headers.get("cache-control") ?? "", /private/, "a shared cache must never keep it");
  assert.equal((await call(path, { cookie: operator.cookie })).status, 200, "staff");
});

test("a citizen sees only their own reports on the profile and in the data export", async () => {
  const me = await newCitizen();
  const other = await newCitizen();
  const { cookie } = await newCitizenSession(me.id);
  const mine = await newReport(me.id, "nou", "groapa mea din fata casei");
  const theirs = await newReport(other.id, "nou", "groapa altui om, cu numele lui");

  const exported = await call("/api/citizen/export", { cookie });
  assert.equal(exported.status, 200);
  assert.deepEqual((exported.data.reports as { id: string }[]).map((r) => r.id), [mine]);

  const profile = await call("/profile", { cookie });
  assert.equal(profile.status, 200);
  assert.ok(profile.text.includes("groapa mea din fata casei"));
  assert.ok(!profile.text.includes(theirs) && !profile.text.includes("groapa altui om"));
});
