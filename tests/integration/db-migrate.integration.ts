import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";

// What the visitors notice while db/migrate.ts runs on a database in use. In a database of its own,
// so taking a column away here disturbs nothing else.
const dbUrl = process.env.DATABASE_URL ?? "";
if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run integration tests against Neon.");
}
const name = `aici_migrate_${process.pid}`;
const testUrl = new URL(dbUrl);
testUrl.pathname = `/${name}`;

const admin = postgres(dbUrl, { max: 1, onnotice: () => {} });
const sql = postgres(testUrl.toString(), { onnotice: () => {} });

const migrate = () =>
  new Promise<{ code: number; output: string }>((done) => {
    const child = execFile(
      process.execPath,
      ["--conditions=react-server", "--import", "tsx", "db/migrate.ts"],
      { env: { ...process.env, DATABASE_URL: testUrl.toString() } },
      (_, stdout, stderr) => done({ code: child.exitCode ?? 1, output: stdout + stderr })
    );
  });

// A transaction that has read a table and stays open, like a dump or a session somebody forgot.
const keepOpen = (table: string, ms: number) =>
  sql.begin(async (tx) => {
    await tx`select 1 from ${tx(table)} limit 1`;
    await sleep(ms);
  });

before(async () => {
  await admin`create database ${admin(name)}`;
  await sql.file(path.join("db", "init.sql"));
});

after(async () => {
  await sql.end({ timeout: 1 });
  await admin`drop database ${admin(name)} with (force)`;
  await admin.end();
});

test("visitors are not held up while the migration waits for a table in use", { timeout: 60_000 }, async () => {
  const open = keepOpen("reports", 6000);
  let running = true;
  const migration = migrate().finally(() => (running = false));
  let slowest = 0;
  while (running) {
    const asked = Date.now();
    await sql`select count(*) from reports`;
    slowest = Math.max(slowest, Date.now() - asked);
    await sleep(50);
  }
  await open;
  const { code, output } = await migration;
  assert.equal(code, 0, output);
  assert.ok(slowest < 2500, `a visitor waited ${slowest} ms`);
  assert.match(output, /busy/, "the migration never had to wait, so this test showed nothing");
});

test("a new column of reports comes together with the right to read it", { timeout: 60_000 }, async () => {
  // A database from before the column. The migration adds it, and then has to wait for the photos.
  await sql`alter table reports drop column cell`;
  const open = keepOpen("report_photos", 6000);
  let running = true;
  const migration = migrate().finally(() => (running = false));
  const look = async () => {
    const [now] = await sql`
      select count(*)::int as there, count(*) filter (where has_column_privilege('app_public', attrelid, attnum, 'select'))::int as readable
      from pg_attribute where attrelid = 'reports'::regclass and attname = 'cell' and not attisdropped
    `;
    return `there: ${now.there}, readable: ${now.readable}`;
  };
  const seen = new Set<string>();
  while (running) {
    seen.add(await look());
    await sleep(50);
  }
  await open;
  const { code, output } = await migration;
  assert.equal(code, 0, output);
  assert.equal(await look(), "there: 1, readable: 1");
  assert.ok(!seen.has("there: 1, readable: 0"), "the column was there, but nobody could read it");
});
