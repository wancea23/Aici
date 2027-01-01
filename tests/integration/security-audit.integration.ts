import { after, test } from "node:test";
import assert from "node:assert/strict";
import { format } from "node:util";
import { PASSWORD, call, loadOwner, newCitizen, newCitizenSession, newStaff, newStaffSession, testIp } from "./security-helpers";

after(async () => {
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

// The log lines about one account, as "action status", without the ones already seen.
async function linesOf(id: string) {
  const { default: sql } = await loadOwner();
  const rows = await sql`select action || ' ' || status as line, ip from staff_audit_log where actor_id = ${id} or target_id = ${id}`;
  return { lines: rows.map((r) => r.line as string), ips: rows.map((r) => r.ip as string | null) };
}

test("sign ins, password changes and admin actions of staff leave a line, with the address", async () => {
  const { createResetLink } = await import("../../src/features/staff/accounts");
  const admin = await newStaff("admin");
  const adminCookie = (await newStaffSession(admin.id)).cookie;
  const user = await newStaff("operator", PASSWORD);
  const ip = testIp();
  const admins = (path: string, body: unknown) => call(path, { body, cookie: adminCookie, ip });

  await call("/api/auth/login", { body: { email: user.email, password: "gresita" }, ip });
  const { cookie } = await newStaffSession(user.id);
  await call("/api/auth/password", { body: { current: "gresita", password: "x" }, cookie, ip });
  assert.equal((await call("/api/auth/reset", { body: { token: await createResetLink(user.id, user.email, admin.id), password: PASSWORD }, ip })).status, 200);
  const again = await newStaffSession(user.id);
  assert.equal((await call("/api/auth/password", { body: { current: PASSWORD, password: `${PASSWORD} 2` }, cookie: again.cookie, ip })).status, 200);
  assert.equal((await admins("/api/admin/staff", { email: `sec-a-${user.email}`, role: "operator" })).status, 200);
  assert.equal((await admins(`/api/admin/staff/${user.id}`, { action: "deactivate" })).status, 200);
  assert.equal((await admins(`/api/admin/staff/${user.id}`, { action: "reset_link" })).status, 400, "no way back in for a turned off account");

  const mine = await linesOf(user.id);
  for (const line of ["auth.login failure", "auth.password.changed failure", "auth.password.reset success", "auth.password.changed success", "staff.deactivated success"]) {
    assert.ok(mine.lines.includes(line), `no "${line}" in: ${mine.lines.join(", ")}`);
  }
  assert.ok(mine.ips.every((x) => x === ip), "staff lines keep the address they came from");
  assert.ok((await linesOf(admin.id)).lines.includes("staff.invited success"));
});

test("a line the database refuses is reported in the server log without what it holds", async (t) => {
  const { audit } = await import("../../src/server/security/audit");
  const print = t.mock.method(console, "error", () => {});
  const holds = { ip: "203.0.113.77", userAgent: "TestBrowser/1.0", email: "ana@example.test" };
  // no such status: the error of the database repeats the whole row
  await audit({ action: "test.refused", status: "maybe" as "failure", client: holds, details: { email: holds.email } });
  const printed = format(...print.mock.calls[0].arguments);
  for (const value of Object.values(holds)) assert.ok(!printed.includes(value), value);
  assert.match(printed, /audit write failed test\.refused .*23514/);
});

test("export, reset and deletion by a citizen leave a line, without the address", async () => {
  const { createPasswordReset } = await import("../../src/features/citizens/accounts");
  const { id } = await newCitizen(PASSWORD);
  assert.equal((await call("/api/citizen/reset", { body: { token: await createPasswordReset(id), password: PASSWORD } })).status, 200);
  const { cookie } = await newCitizenSession(id);
  assert.equal((await call("/api/citizen/export", { cookie })).status, 200);
  assert.equal((await call("/api/citizen/delete", { body: { password: PASSWORD, confirm: "STERGE" }, cookie })).status, 200);

  const { lines, ips } = await linesOf(id);
  for (const line of ["citizen.password_reset success", "citizen.data_export success", "citizen.account_delete success"]) {
    assert.ok(lines.includes(line), `no "${line}" in: ${lines.join(", ")}`);
  }
  assert.ok(ips.every((x) => x === null));
});

test("only the right password tells that an address waits to be confirmed", async () => {
  const { createSignup } = await import("../../src/features/citizens/accounts");
  const { hashPassword } = await import("../../src/server/security/password");
  const email = `sec-wait-${testIp()}@example.test`;
  await createSignup(email, await hashPassword(PASSWORD));
  const answer = async (address: string, password: string) => {
    const res = await call("/api/citizen/login", { body: { email: address, password } });
    return `${res.status} ${res.text}`;
  };
  const unknown = await answer(`no-${email}`, "gresita");
  assert.equal(await answer(email, "gresita"), unknown, "an unconfirmed address looks like an unknown one");
  assert.notEqual(await answer(email, PASSWORD), unknown);
});
