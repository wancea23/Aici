import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadOwner, newCitizen, newReport } from "./security-helpers";

const loadApp = () => import("../../src/server/db/app");
const loadAccess = () => import("../../src/server/db/access");

after(async () => {
  const { default: sql } = await loadOwner();
  const { default: getAppSql } = await loadApp();
  await getAppSql().end({ timeout: 5 });
  await sql.end({ timeout: 5 });
});

async function codeOf(run: () => Promise<unknown>) {
  try {
    await run();
    return "no error";
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

// The whole list, not a few samples: a grant added anywhere shows up here as a difference.
test("the app's two roles may do exactly this and nothing else", async () => {
  const { default: sql } = await loadOwner();
  const tables = await sql`
    select grantee || ' ' || lower(privilege_type) || ' ' || table_name as line
    from information_schema.role_table_grants
    where table_schema = 'public' and grantee in ('app_data', 'app_public')
    order by 1
  `;
  assert.deepEqual(tables.map((r) => r.line), [
    "app_data insert report_events",
    "app_data insert report_photos",
    "app_data insert reports",
    "app_data select report_events",
    "app_data select report_photos",
    "app_data select reports",
    "app_data update reports",
  ]);

  // rights on single columns, without the ones that come with a right on the whole table
  const columns = await sql`
    select grantee || ' ' || lower(privilege_type) || ' ' || table_name || '.' || column_name as line
    from information_schema.column_privileges c
    where table_schema = 'public' and grantee in ('app_data', 'app_public')
      and not exists (
        select 1 from information_schema.role_table_grants t
        where t.grantee = c.grantee and t.table_schema = 'public' and t.table_name = c.table_name and t.privilege_type = c.privilege_type
      )
    order by 1
  `;
  assert.deepEqual(
    columns.map((r) => r.line),
    ["category", "cell", "created_at", "description", "duplicate_of", "geom", "id", "status"].map((c) => `app_public select reports.${c}`)
  );

  // PUBLIC means every role: only PostGIS's own tables, none of ours
  const everyone = await sql`
    select distinct table_name from information_schema.role_table_grants
    where table_schema = 'public' and grantee = 'PUBLIC'
      and table_name not in ('geography_columns', 'geometry_columns', 'spatial_ref_sys')
  `;
  assert.equal(everyone.length, 0, JSON.stringify(everyone));

  const roles = await sql`
    select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname in ('app_data', 'app_public') order by 1
  `;
  for (const r of roles) assert.ok(!r.rolsuper && !r.rolbypassrls && !r.rolcreaterole && !r.rolcreatedb, r.rolname);
  const member = await sql`
    select g.rolname from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles r on r.oid = m.member where r.rolname in ('app_data', 'app_public')
  `;
  assert.deepEqual(member.map((r) => r.rolname), ["app_public"]);
});

test("row level security is on, with exactly the known policies and triggers", async () => {
  const { default: sql } = await loadOwner();
  const secured = await sql`
    select relname from pg_class where relrowsecurity and relnamespace = 'public'::regnamespace order by 1
  `;
  assert.deepEqual(secured.map((r) => r.relname), ["report_events", "report_photos", "reports"]);

  // A policy only ever adds rows, so one more of them is a hole, whatever its name says.
  const policies = await sql`
    select tablename || ' ' || policyname || ' ' || cmd || ' ' || permissive as line from pg_policies where schemaname = 'public' order by 1
  `;
  assert.deepEqual(policies.map((r) => r.line), [
    "report_events report_events_owner_select SELECT PERMISSIVE",
    "report_events report_events_staff ALL PERMISSIVE",
    "report_photos report_photos_insert INSERT PERMISSIVE",
    "report_photos report_photos_select SELECT PERMISSIVE",
    "reports reports_insert INSERT PERMISSIVE",
    "reports reports_owner_select SELECT PERMISSIVE",
    "reports reports_public_select SELECT PERMISSIVE",
    "reports reports_staff_all ALL PERMISSIVE",
  ]);

  const triggers = await sql`
    select tgname from pg_trigger where not tgisinternal and tgenabled = 'O'
      and tgrelid in ('staff_audit_log'::regclass, 'report_events'::regclass) order by 1
  `;
  assert.deepEqual(triggers.map((r) => r.tgname), ["report_events_no_change", "staff_audit_log_no_change", "staff_audit_log_no_truncate"]);
});

test("one social account opens one citizen account, and reports outlive the citizen", async () => {
  const { default: sql } = await loadOwner();
  const rows = await sql`
    select pg_get_constraintdef(oid) as rule from pg_constraint
    where conrelid in ('citizen_identities'::regclass, 'reports'::regclass) and contype in ('u', 'f')
  `;
  const rules = rows.map((r) => r.rule as string);
  assert.ok(rules.includes("UNIQUE (provider, provider_user_hash)"), rules.join("; "));
  assert.ok(rules.includes("UNIQUE (user_id, provider)"), rules.join("; "));
  assert.ok(rules.includes("FOREIGN KEY (citizen_id) REFERENCES citizen_users(id) ON DELETE SET NULL"), rules.join("; "));
});

test("a citizen can't change a report, write its history or read the accounts", async () => {
  const { default: sql } = await loadOwner();
  const { withAccess } = await loadAccess();
  const { id: citizenId } = await newCitizen();
  const mine = await newReport(citizenId);
  const statusNow = async () => (await sql`select status from reports where id = ${mine}`)[0].status;

  // the role may update reports (staff need it), so only the policies stand in the way here
  for (const ctx of [{ citizenId }, {}, { publicDetails: true }]) {
    const changed = await withAccess(ctx, (tx) => tx`update reports set status = 'rezolvat' where id = ${mine} returning id`);
    assert.equal(changed.length, 0, JSON.stringify(ctx));
    assert.equal(
      await codeOf(() => withAccess(ctx, (tx) => tx`
        insert into report_events (id, report_id, status, previous_status, note)
        values (${randomUUID()}, ${mine}, 'rezolvat', 'nou', 'scris de cetatean')
      `)),
      "42501",
      "no line in the history"
    );
    assert.equal(await codeOf(() => withAccess(ctx, (tx) => tx`delete from reports where id = ${mine}`)), "42501");
  }
  assert.equal(await statusNow(), "nou");

  for (const table of [
    "citizen_users", "citizen_sessions", "citizen_signups", "citizen_password_resets", "citizen_identities", "oauth_states", "oauth_pending_links",
    "login_challenges", "staff_users", "staff_sessions", "staff_credential_tokens", "staff_audit_log", "staff_rate_limits",
  ]) {
    assert.equal(await codeOf(() => withAccess({ staff: true }, (tx) => tx`select 1 from ${tx(table)} limit 1`)), "42501", table);
  }
  for (const table of ["report_photos", "report_events"]) {
    assert.equal(await codeOf(() => withAccess({ publicOnly: true }, (tx) => tx`select 1 from ${tx(table)} limit 1`)), "42501", `app_public, ${table}`);
  }
});

// CI only ever starts from a new database, so an old one that drifted needs its own check.
test("db:migrate puts the rules back in a database where they were loosened", async () => {
  const { default: sql } = await loadOwner();
  const { spawnSync } = await import("node:child_process");
  const state = async () => [
    await sql`select tablename, policyname, cmd, qual, with_check from pg_policies where schemaname = 'public' order by 1, 2`,
    await sql`select grantee, table_name, column_name, privilege_type from information_schema.column_privileges
      where table_schema = 'public' and grantee in ('app_data', 'app_public') order by 1, 2, 3, 4`,
    await sql`select relname from pg_class where relrowsecurity and relnamespace = 'public'::regnamespace order by 1`,
  ].map((rows) => rows.map((r) => ({ ...r })));

  const before = await state();
  await sql`alter policy reports_public_select on reports using (true)`;
  await sql`create policy reports_any_update on reports for update using (true) with check (true)`;
  await sql`grant select (location) on reports to app_public`;
  await sql`grant select on citizen_users to app_data`;
  await sql`alter table reports disable row level security`;
  assert.notDeepEqual(await state(), before);

  const run = spawnSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "db/migrate.ts"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(await state(), before);
});
