import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Require an explicit local/CI Postgres URL and refuse to run against the shared Neon DB.
const dbUrl = process.env.DATABASE_URL ?? "";
if (!dbUrl) {
  throw new Error("DATABASE_URL is required to run PostGIS DB & RLS integration tests.");
}
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run destructive integration tests against Neon.");
}

process.env.STAFF_PASSWORD_PEPPER ??= "11".repeat(32);
process.env.DATA_ENCRYPTION_KEY ??= "22".repeat(32);
process.env.ALTCHA_HMAC_KEY ??= "33".repeat(32);
process.env.APP_DB_PASSWORD ??= "test-app-data-password";

const load = {
  owner: () => import("../../src/server/db/owner"),
  app: () => import("../../src/server/db/app"),
  access: () => import("../../src/server/db/access"),
  crypto: () => import("../../src/server/security/crypto"),
  fingerprint: () => import("../../src/features/photos/fingerprint"),
  duplicates: () => import("../../src/features/reports/duplicates"),
  rateLimit: () => import("../../src/server/security/rate-limit"),
  cells: () => import("../../src/features/reports/cells"),
  queries: () => import("../../src/features/reports/queries"),
};

let citizenA = "";
let citizenB = "";
let openReportA = "";
let rejectedReportA = "";
let anonOpenReport = "";
let eventA = "";

async function pgCodeOf(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return (err as { code?: string })?.code;
  }
}

before(async () => {
  const { default: sql } = await load.owner();
  const { encryptBytes, encryptText, emailIndex } = await load.crypto();
  const { photoFingerprint } = await load.fingerprint();

  // Seed two citizen accounts and three reports (open citizen, rejected citizen, open anonymous).
  citizenA = randomUUID();
  citizenB = randomUUID();
  openReportA = randomUUID();
  rejectedReportA = randomUUID();
  anonOpenReport = randomUUID();
  eventA = randomUUID();

  const emailA = `ci-a-${citizenA}@example.test`;
  const emailB = `ci-b-${citizenB}@example.test`;

  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values
      (${citizenA}, ${emailIndex(emailA)}, ${encryptText(emailA, `citizen:${citizenA}:email`)}, 'hash-a'),
      (${citizenB}, ${emailIndex(emailB)}, ${encryptText(emailB, `citizen:${citizenB}:email`)}, 'hash-b')
  `;

  // Exact Chisinau coordinates; geom stores the point rounded to 3 decimals (~100 m).
  const insertSeedReport = async (id: string, status: string, ownerId: string | null, lat: number, lng: number) => {
    const photo = Buffer.from(`RIFF0000WEBP-test-${id}`);
    await sql`
      insert into reports (id, category, description, location, status, geom, citizen_id)
      values (
        ${id},
        'groapa',
        ${encryptText(`seed-${id}`, `report:${id}:description`)},
        ${encryptText(`${lat},${lng}`, `report:${id}:location`)},
        ${status},
        ST_SetSRID(ST_MakePoint(${Math.round(lng * 1000) / 1000}, ${Math.round(lat * 1000) / 1000}), 4326),
        ${ownerId}
      )
    `;
    await sql`
      insert into report_photos (report_id, data, sha256)
      values (${id}, ${encryptBytes(photo, `report:${id}:photo`)}, ${photoFingerprint(photo)})
    `;
  };

  await insertSeedReport(openReportA, "nou", citizenA, 47.0245, 28.8322);
  await insertSeedReport(rejectedReportA, "respins", citizenA, 47.0245, 28.8322);
  await insertSeedReport(anonOpenReport, "nou", null, 47.05, 28.86);

  await sql`
    insert into report_events (id, report_id, status, previous_status, note)
    values (${eventA}, ${openReportA}, 'in_lucru', 'nou', ${encryptText("Echipa pleaca", `event:${eventA}:note`)})
  `;
});

after(async () => {
  const { default: sql } = await load.owner();
  const { default: getAppSql } = await load.app();
  await getAppSql().end({ timeout: 5 });
  await sql.end({ timeout: 5 });
});

test("schema has PostGIS, generated cell column, key indexes, and least-privilege roles", async () => {
  const { default: sql } = await load.owner();

  const roles = await sql<{ rolname: string }[]>`
    select rolname from pg_roles where rolname in ('app_data', 'app_public') order by rolname
  `;
  assert.deepEqual(roles.map((r) => r.rolname), ["app_data", "app_public"]);

  const indexes = await sql<{ indexname: string }[]>`
    select indexname from pg_indexes
    where schemaname = 'public'
      and indexname in ('reports_open_cell_idx', 'staff_rate_limits_last_idx', 'reports_geom_idx', 'staff_audit_login_idx')
    order by indexname
  `;
  assert.deepEqual(
    indexes.map((i) => i.indexname),
    ["reports_geom_idx", "reports_open_cell_idx", "staff_audit_login_idx", "staff_rate_limits_last_idx"]
  );

  const { cellsNear } = await load.cells();
  const [row] = await sql<{ cell: string }[]>`select cell::text as cell from reports where id = ${openReportA}`;
  const expectedCell = Math.round(47.0245 * 1000) * 1_000_000 + Math.round(28.8322 * 1000);
  assert.equal(row.cell, String(expectedCell));
  assert.ok(cellsNear(47.0245, 28.8322, 95).includes(Number(row.cell)));
});

test("A01: app_public reads only public columns of non-rejected reports and cannot write", async () => {
  const { withAccess } = await load.access();

  const visible = await withAccess({ publicOnly: true }, (tx) => tx<{ id: string }[]>`
    select id, category, description, status, geom, duplicate_of, created_at, cell
    from reports
    where id in (${openReportA}, ${rejectedReportA}, ${anonOpenReport})
  `);
  const ids = visible.map((r) => r.id);
  assert.ok(ids.includes(openReportA));
  assert.ok(ids.includes(anonOpenReport));
  assert.ok(!ids.includes(rejectedReportA), "rejected report must never appear in app_public reads");

  // Column-level privilege lockdown: citizen_id and exact encrypted location are denied (42501).
  assert.equal(
    await pgCodeOf(() =>
      withAccess({ publicOnly: true }, (tx) => tx`select citizen_id from reports limit 1`)
    ),
    "42501"
  );
  assert.equal(
    await pgCodeOf(() =>
      withAccess({ publicOnly: true }, (tx) => tx`select location from reports limit 1`)
    ),
    "42501"
  );

  // app_public has no write permissions at all.
  assert.equal(
    await pgCodeOf(() =>
      withAccess({ publicOnly: true }, (tx) =>
        tx`update reports set status = 'rezolvat' where id = ${openReportA}`
      )
    ),
    "42501"
  );
  assert.equal(
    await pgCodeOf(() =>
      withAccess({ publicOnly: true }, (tx) => tx`delete from reports where id = ${openReportA}`)
    ),
    "42501"
  );
});

test("A01: reports insert policy blocks forged status, forged duplicate_of, and impersonated citizen_id", async () => {
  const { withAccess } = await load.access();

  const insertAttempt = (
    ctx: { citizenId?: string; staff?: boolean },
    fields: { status?: string; duplicateOf?: string | null; citizenId?: string | null }
  ) =>
    withAccess(ctx, (tx) => tx`
      insert into reports (id, category, description, location, status, geom, duplicate_of, citizen_id)
      values (
        ${randomUUID()},
        'groapa',
        'enc:v1:dummy',
        'enc:v1:dummy',
        ${fields.status ?? "nou"},
        ST_SetSRID(ST_MakePoint(28.832, 47.024), 4326),
        ${fields.duplicateOf ?? null},
        ${fields.citizenId ?? null}
      )
    `);

  // Valid anonymous insert passes.
  await assert.doesNotReject(() => insertAttempt({}, { status: "nou", duplicateOf: null, citizenId: null }));

  // Valid signed-in citizen insert under own ID passes.
  await assert.doesNotReject(() =>
    insertAttempt({ citizenId: citizenA }, { status: "nou", duplicateOf: null, citizenId: citizenA })
  );

  // Forged status ('rezolvat') is rejected by RLS (42501).
  assert.equal(await pgCodeOf(() => insertAttempt({}, { status: "rezolvat" })), "42501");

  // Forged group link (duplicate_of) is rejected by RLS (42501).
  assert.equal(await pgCodeOf(() => insertAttempt({}, { duplicateOf: openReportA })), "42501");

  // Anonymous request claiming Citizen A's ID is rejected (42501).
  assert.equal(await pgCodeOf(() => insertAttempt({}, { citizenId: citizenA })), "42501");

  // Citizen A impersonating Citizen B is rejected (42501).
  assert.equal(await pgCodeOf(() => insertAttempt({ citizenId: citizenA }, { citizenId: citizenB })), "42501");
});

test("A01: rejected reports, photos, and report_events enforce tenant and staff isolation", async () => {
  const { withAccess } = await load.access();

  // Rejected report: visible to Citizen A (owner) and staff, hidden from Citizen B and anonymous.
  const asOwner = await withAccess({ citizenId: citizenA }, (tx) => tx<{ id: string }[]>`
    select id from reports where id = ${rejectedReportA}
  `);
  const asOther = await withAccess({ citizenId: citizenB }, (tx) => tx<{ id: string }[]>`
    select id from reports where id = ${rejectedReportA}
  `);
  const asAnon = await withAccess({}, (tx) => tx<{ id: string }[]>`
    select id from reports where id = ${rejectedReportA}
  `);
  const asStaff = await withAccess({ staff: true }, (tx) => tx<{ id: string }[]>`
    select id from reports where id = ${rejectedReportA}
  `);
  assert.equal(asOwner.length, 1);
  assert.equal(asStaff.length, 1);
  assert.equal(asOther.length, 0);
  assert.equal(asAnon.length, 0);

  // Photos with publicDetails=false: only owner and staff see Citizen A's open photo.
  const photoAnonClosed = await withAccess({ publicDetails: false }, (tx) => tx`
    select report_id from report_photos where report_id = ${openReportA}
  `);
  const photoOtherClosed = await withAccess({ citizenId: citizenB, publicDetails: false }, (tx) => tx`
    select report_id from report_photos where report_id = ${openReportA}
  `);
  const photoOwner = await withAccess({ citizenId: citizenA, publicDetails: false }, (tx) => tx`
    select report_id from report_photos where report_id = ${openReportA}
  `);
  const photoStaff = await withAccess({ staff: true, publicDetails: false }, (tx) => tx`
    select report_id from report_photos where report_id = ${rejectedReportA}
  `);
  assert.equal(photoAnonClosed.length, 0);
  assert.equal(photoOtherClosed.length, 0);
  assert.equal(photoOwner.length, 1);
  assert.equal(photoStaff.length, 1);

  // Photos with publicDetails=true: anonymous sees open photo, NEVER rejected photo.
  const photoAnonOpen = await withAccess({ publicDetails: true }, (tx) => tx`
    select report_id from report_photos where report_id = ${openReportA}
  `);
  const photoAnonRejected = await withAccess({ publicDetails: true }, (tx) => tx`
    select report_id from report_photos where report_id = ${rejectedReportA}
  `);
  assert.equal(photoAnonOpen.length, 1);
  assert.equal(photoAnonRejected.length, 0);

  // Citizen B cannot attach a photo to a report belonging to Citizen A.
  const newCitizenAReport = randomUUID();
  await withAccess({ citizenId: citizenA }, (tx) => tx`
    insert into reports (id, category, description, location, geom, citizen_id)
    values (${newCitizenAReport}, 'groapa', 'enc:v1:d', 'enc:v1:l', ST_SetSRID(ST_MakePoint(28.832, 47.024), 4326), ${citizenA})
  `);
  assert.equal(
    await pgCodeOf(() =>
      withAccess({ citizenId: citizenB }, (tx) => tx`
        insert into report_photos (report_id, data, sha256)
        values (${newCitizenAReport}, ${Buffer.from("fake")}, 'deadbeef')
      `)
    ),
    "42501"
  );

  // report_events: visible to report owner and staff; hidden from other citizens and anonymous.
  const eventsOwner = await withAccess({ citizenId: citizenA }, (tx) => tx`
    select id from report_events where report_id = ${openReportA}
  `);
  const eventsOther = await withAccess({ citizenId: citizenB }, (tx) => tx`
    select id from report_events where report_id = ${openReportA}
  `);
  const eventsAnon = await withAccess({}, (tx) => tx`
    select id from report_events where report_id = ${openReportA}
  `);
  const eventsStaff = await withAccess({ staff: true }, (tx) => tx`
    select id from report_events where report_id = ${openReportA}
  `);
  assert.equal(eventsOwner.length, 1);
  assert.equal(eventsStaff.length, 1);
  assert.equal(eventsOther.length, 0);
  assert.equal(eventsAnon.length, 0);
});

test("A08 & A09: report_events and staff_audit_log triggers block tampering even as DB owner", async () => {
  const { default: sql } = await load.owner();

  // report_events cannot be edited in place.
  await assert.rejects(
    () => sql`update report_events set status = 'rezolvat' where id = ${eventA}`,
    /append only/
  );

  // staff_audit_log refuses UPDATE, DELETE, and TRUNCATE.
  const [logRow] = await sql<{ id: string }[]>`
    insert into staff_audit_log (action, status, details)
    values ('ci.test', 'success', '{}'::jsonb)
    returning id::text as id
  `;
  await assert.rejects(
    () => sql`update staff_audit_log set status = 'failure' where id = ${logRow.id}`,
    /append only/
  );
  await assert.rejects(
    () => sql`delete from staff_audit_log where id = ${logRow.id}`,
    /append only/
  );
  await assert.rejects(() => sql`truncate table staff_audit_log`, /append only/);
});

test("A05 & scaling: openGroupsNear finds nearby open reports via cell index and ignores rejected/far ones", async () => {
  const { withAccess } = await load.access();
  const { openGroupsNear } = await load.duplicates();

  const near = await withAccess({ publicOnly: true }, (tx) =>
    openGroupsNear(tx, "groapa", 47.0245, 28.8322)
  );
  const nearIds = near.map((g) => g.id);
  assert.ok(nearIds.includes(openReportA), "nearby open report must be returned");
  assert.ok(!nearIds.includes(rejectedReportA), "rejected report must not match");
  assert.ok(!nearIds.includes(anonOpenReport), "far report (>2 km away) must not match");
});

test("A06 & A07: atomic hit() enforces exact burst limit under concurrent requests", async () => {
  const { hit, clearLimit } = await load.rateLimit();
  const rule = { name: "ci-burst-test", windowSec: 60, max: 20 };
  const id = `ip-${randomUUID()}`;

  try {
    const results = await Promise.all(Array.from({ length: 25 }, () => hit(rule, id)));
    const allowed = results.filter((r) => !r.blocked).length;
    const blocked = results.filter((r) => r.blocked).length;
    assert.equal(allowed, 20, "exactly 20 requests should pass under burst");
    assert.equal(blocked, 5, "remaining 5 requests should be blocked");
  } finally {
    await clearLimit(rule, id);
  }
});

test("A06 & A07: atomic hitFree() caps anonymous free slots under burst without climbing past challengeAfter + 1", async () => {
  const { default: sql } = await load.owner();
  const { hitFree, clearLimit } = await load.rateLimit();
  const rule = { name: "ci-free-burst-test", windowSec: 60, max: 300, challengeAfter: 10 };
  const id = `ip-${randomUUID()}`;

  try {
    const results = await Promise.all(Array.from({ length: 16 }, () => hitFree(rule, id)));
    const free = results.filter((r) => !r.needsChallenge && !r.blocked).length;
    const challenged = results.filter((r) => r.needsChallenge && !r.blocked).length;
    assert.equal(free, 10, "exactly 10 concurrent anonymous requests should pass without ALTCHA");
    assert.equal(challenged, 6, "remaining 6 concurrent requests should require ALTCHA");

    const [row] = await sql<{ attempts: number }[]>`
      select attempts from staff_rate_limits where rate_key = ${`${rule.name}:${id}`}
    `;
    assert.equal(row.attempts, 11, "counter must stop climbing once past challengeAfter");
  } finally {
    await clearLimit(rule, id);
  }
});

test("A01: listReports decrypts exact coordinates for staff while listPublicReports stays rounded", async () => {
  const { default: sql } = await load.owner();
  const { listReports, listPublicReports } = await load.queries();

  const legacyId = randomUUID();
  await sql`
    insert into reports (id, category, description, location, status, geom)
    values (${legacyId}, 'groapa', '', '', 'nou', ST_SetSRID(ST_MakePoint(28.841, 47.031), 4326))
  `;

  try {
    const staffReports = await listReports();
    const staffExact = staffReports.find((r) => r.id === openReportA);
    assert.ok(staffExact, "staff listReports should include seeded open report");
    assert.equal(staffExact.lat, 47.0245);
    assert.equal(staffExact.lng, 28.8322);
    assert.equal(staffExact.exactLocation, true);

    const staffLegacy = staffReports.find((r) => r.id === legacyId);
    assert.ok(staffLegacy, "staff listReports should include legacy row without encrypted location");
    assert.equal(staffLegacy.lat, 47.031);
    assert.equal(staffLegacy.lng, 28.841);
    assert.equal(staffLegacy.exactLocation, false);

    const publicReports = await listPublicReports(false, 100);
    const pub = publicReports.find((r) => r.id === openReportA);
    assert.ok(pub, "public listPublicReports should include seeded open report");
    assert.equal(pub.lat, 47.025);
    assert.equal(pub.lng, 28.832);
    assert.equal("exactLocation" in pub, false);
  } finally {
    await sql`delete from reports where id = ${legacyId}`;
  }
});

test("the panel says when a text or a location can't be decrypted", async () => {
  const { default: sql } = await load.owner();
  const { listReports } = await load.queries();
  const broken = `enc:v1:${"A".repeat(80)}`;
  const id = randomUUID();
  await sql`
    insert into reports (id, category, description, location, status, geom)
    values (${id}, 'groapa', ${broken}, ${broken}, 'nou', ST_SetSRID(ST_MakePoint(28.841, 47.031), 4326))
  `;
  await sql`
    insert into report_events (id, report_id, status, previous_status, note)
    values (${randomUUID()}, ${id}, 'nou', 'nou', ${broken})
  `;
  try {
    const [report] = await listReports({ filter: null, page: 1, code: id.slice(0, 8) });
    assert.deepEqual(report.damaged, { description: true, location: true });
    assert.deepEqual([report.description, report.exactLocation], ["", false]);
    assert.equal(report.events[0].damaged, true);

    // nothing written, or a row from before the exact location was kept, is not damaged
    await sql`update reports set description = '', location = '' where id = ${id}`;
    const [empty] = await listReports({ filter: null, page: 1, code: id.slice(0, 8) });
    assert.deepEqual(empty.damaged, { description: false, location: false });
  } finally {
    await sql`delete from reports where id = ${id}`;
  }
});

test("the panel reaches every report page by page, and its totals count all of them", async () => {
  const { default: sql } = await load.owner();
  const { countReports, listReports } = await load.queries();
  const { answerDeadline } = await import("../../src/features/reports/deadline");
  const { countFor, PAGE_SIZE, pagesFor } = await import("../../src/features/reports/board");

  const insert = async (status: string, createdAt: Date, duplicateOf: string | null = null) => {
    const id = randomUUID();
    await sql`
      insert into reports (id, category, description, location, status, geom, created_at, duplicate_of)
      values (${id}, 'groapa', '', '', ${status}, ST_SetSRID(ST_MakePoint(28.841, 47.031), 4326), ${createdAt}, ${duplicateOf})
    `;
    return id;
  };
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
  const before = await countReports();

  // More than two pages from the very same moment, where only the id can keep the order steady.
  const sameMoment = hoursAgo(24 * 10);
  const many = await Promise.all(Array.from({ length: PAGE_SIZE * 2 + 5 }, () => insert("nou", sameMoment)));
  // Every hour around the moment the 30 days run out, which is midnight in Chisinau, not in UTC.
  const edge = await Promise.all(
    Array.from({ length: 72 }, async (_, i) => {
      const at = hoursAgo(24 * 29 + i);
      return { id: await insert("in_lucru", at), late: (answerDeadline(at.toISOString(), "in_lucru")?.daysLeft ?? 0) < 0 };
    })
  );
  const closed = await insert("rezolvat", hoursAgo(24 * 60));
  // Grouped under another one, so it is not an entry of its own.
  const grouped = await insert("nou", sameMoment, many[0]);
  const inserted = [...many, ...edge.map((r) => r.id), closed, grouped];

  try {
    const late = edge.filter((r) => r.late).length;
    assert.ok(late > 0 && late < edge.length, "the test needs reports on both sides of the deadline");

    const totals = await countReports();
    assert.equal(totals.nou - before.nou, many.length);
    assert.equal(totals.in_lucru - before.in_lucru, edge.length);
    assert.equal(totals.rezolvat - before.rezolvat, 1);
    assert.equal(totals.respins, before.respins);
    assert.equal(totals.overdue - before.overdue, late);

    const readAll = async (filter: "nou" | "overdue" | null) => {
      const ids: string[] = [];
      const pages = pagesFor(countFor(filter, totals));
      for (let page = 1; page <= pages; page++) {
        const reports = await listReports({ filter, page });
        assert.ok(page === pages || reports.length === PAGE_SIZE, "only the last page may be shorter");
        ids.push(...reports.map((r) => r.id));
      }
      assert.deepEqual(await listReports({ filter, page: pages + 1 }), [], "nothing is left after the last page");
      assert.equal(new Set(ids).size, ids.length, "no report is on two pages");
      assert.equal(ids.length, countFor(filter, totals));
      return new Set(ids);
    };

    const all = await readAll(null);
    for (const id of [...many, ...edge.map((r) => r.id), closed]) assert.ok(all.has(id));
    assert.ok(!all.has(grouped));

    const fresh = await readAll("nou");
    assert.ok(many.every((id) => fresh.has(id)) && !fresh.has(edge[0].id) && !fresh.has(closed));

    // The database and answerDeadline() must agree on every single report.
    const overdue = await readAll("overdue");
    for (const r of edge) assert.equal(overdue.has(r.id), r.late);
    assert.ok(!overdue.has(closed), "a closed report has no deadline");

    const dates = (await listReports({ filter: "overdue", page: 1 })).map((r) => r.created_at);
    assert.deepEqual(dates, [...dates].sort(), "the longest overdue comes first");

    // A citizen's code finds the report, or the group it was put under.
    for (const [asked, shown] of [[edge[0].id, edge[0].id], [grouped, many[0]]]) {
      const found = await listReports({ filter: null, page: 1, code: asked.slice(0, 8) });
      assert.deepEqual(found.map((r) => r.id), [shown]);
    }
  } finally {
    await sql`delete from reports where id = any(${inserted}::uuid[])`;
  }
});
