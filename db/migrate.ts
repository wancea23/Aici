// Brings an existing database up to date with this version of the app. Safe to run twice.
//   npm run db:migrate
// Run it once everyone is on this version: older code can't read encrypted reports.
import { setTimeout as sleep } from "node:timers/promises";
import postgres, { type TransactionSql } from "postgres";
import { poolOptions } from "@/server/db/options";
import { decryptBytes, encryptBytes, encryptText, isEncryptedBytes, isEncryptedText } from "@/server/security/crypto";
import { photoFingerprint } from "@/features/photos/fingerprint";

// Its own connection, without the 8 seconds limit of the site: changing a big table takes longer.
const url = process.env.DATABASE_URL!;
const sql = postgres(url, { ...poolOptions(url), query_timeout: 0, queue_timeout: 0 });

const coarse = (x: number) => Math.round(x * 1000) / 1000;

const TRIES = 30;

// Every question to the database goes through here. To change a table we have to wait until nobody
// uses it, and everybody who comes after us waits too. So a step waits half a second at most. Then
// it undoes all it did, lets the visitors through and tries again a second later. Half a second is
// also shorter than the one second after which Postgres looks for two sides that wait for each
// other and ends one of them, which could be a visitor.
// "set local" counts for this transaction only, so it works through a pooled address too.
async function step<T>(run: (sql: TransactionSql) => Promise<T>) {
  for (let tries = 1; ; tries++) {
    try {
      return (await sql.begin(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        return run(tx);
      })) as T;
    } catch (err) {
      // 55P03: the half second is over. 40P01: Postgres ended us.
      const { code } = err as { code?: string };
      if (code !== "55P03" && code !== "40P01") throw err;
      if (tries === TRIES) {
        throw new Error(
          `A table was busy ${TRIES} times in a row, so the migration stopped. This step was undone, the ` +
            "ones before it are complete. Something keeps a transaction open: find it with " +
            '"select pid, xact_start, query from pg_stat_activity order by xact_start", close it, ' +
            "then run npm run db:migrate again."
        );
      }
      if (tries === 1) console.log("A table is busy, trying again every second.");
      await sleep(1000);
    }
  }
}

// Who may read and write which reports. It starts from nothing every time: with "create if not
// exists" alone, a policy changed in the code, or a right added by hand, stayed in the old
// database forever. It runs in one transaction with the new columns of reports, so the running
// site never sees the moment without rules, or a new column that nobody may read yet.
async function resetAccess(sql: TransactionSql) {
  await sql`
    do $$
    declare
      t text;
      p record;
    begin
      for t in select tablename from pg_tables where schemaname = 'public' and tableowner = current_user loop
        if exists (select 1 from pg_roles where rolname = 'app_data') then
          execute format('revoke all on %I from app_data', t);
        end if;
        if exists (select 1 from pg_roles where rolname = 'app_public') then
          execute format('revoke all on %I from app_public', t);
        end if;
      end loop;
      for p in select policyname, tablename from pg_policies
               where schemaname = 'public' and tablename in ('reports', 'report_photos', 'report_events') loop
        execute format('drop policy %I on %I', p.policyname, p.tablename);
      end loop;
    end $$
  `;

  // app_data: the role ordinary app queries run as, so row-level security actually applies
  // (it never applies to the owner role this script itself connects as). Structure and
  // policies mirror db/init.sql exactly; see the comments there for what each one does.
  await sql`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'app_data') then
        create role app_data login;
      end if;
    end $$
  `;
  await sql`grant usage on schema public to app_data`;
  await sql`grant select, insert, update on reports to app_data`;
  await sql`grant select, insert on report_photos to app_data`;
  await sql`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'app_public') then
        create role app_public nologin;
      end if;
    end $$
  `;
  await sql`grant app_public to app_data`;
  await sql`grant usage on schema public to app_public`;
  await sql`
    grant select (id, category, description, status, geom, duplicate_of, created_at, cell)
    on reports to app_public
  `;
  await sql`alter table reports enable row level security`;
  await sql`alter table report_photos enable row level security`;
  await sql`
    do $$
    begin
      if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_staff_all') then
        create policy reports_staff_all on reports for all
          using (current_setting('app.is_staff', true) = 'true')
          with check (current_setting('app.is_staff', true) = 'true');
      end if;
      if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_owner_select') then
        create policy reports_owner_select on reports for select
          using (
            citizen_id is not null
            and citizen_id = nullif(current_setting('app.citizen_id', true), '')::uuid
          );
      end if;
      if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_public_select') then
        create policy reports_public_select on reports for select
          using (status <> 'respins');
      end if;
      if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_insert') then
        create policy reports_insert on reports for insert
          with check (
            status = 'nou'
            and duplicate_of is null
            and (
              citizen_id is null
              or citizen_id = nullif(current_setting('app.citizen_id', true), '')::uuid
            )
          );
      end if;
      if not exists (select 1 from pg_policies where tablename = 'report_photos' and policyname = 'report_photos_select') then
        create policy report_photos_select on report_photos for select
          using (
            exists (
              select 1 from reports r
              where r.id = report_photos.report_id
                and (
                  current_setting('app.is_staff', true) = 'true'
                  or (r.citizen_id is not null and r.citizen_id = nullif(current_setting('app.citizen_id', true), '')::uuid)
                  or (current_setting('app.public_details', true) = 'true' and r.status <> 'respins')
                )
            )
          );
      end if;
      if not exists (select 1 from pg_policies where tablename = 'report_photos' and policyname = 'report_photos_insert') then
        create policy report_photos_insert on report_photos for insert
          with check (
            exists (
              select 1 from reports r
              where r.id = report_photos.report_id
                and (r.citizen_id is null or r.citizen_id = nullif(current_setting('app.citizen_id', true), '')::uuid)
            )
          );
      end if;
    end $$
  `;
  // The history of each report, the same as in init.sql.
  await sql`
    create table if not exists report_events (
      id uuid primary key,
      report_id uuid not null references reports (id) on delete cascade,
      status text not null,
      previous_status text not null,
      note text,
      staff_id uuid references staff_users (id) on delete set null,
      created_at timestamptz not null default now()
    )
  `;
  await sql`create index if not exists report_events_report_idx on report_events (report_id, created_at)`;
  await sql`
    create or replace function report_events_append_only() returns trigger as $$
    begin
      raise exception 'report_events is append only';
    end;
    $$ language plpgsql
  `;
  await sql`
    create or replace trigger report_events_no_change
      before update on report_events
      for each row execute function report_events_append_only()
  `;
  await sql`grant select, insert on report_events to app_data`;
  await sql`alter table report_events enable row level security`;
  await sql`
    do $$
    begin
      if not exists (select 1 from pg_policies where tablename = 'report_events' and policyname = 'report_events_staff') then
        create policy report_events_staff on report_events for all
          using (current_setting('app.is_staff', true) = 'true')
          with check (current_setting('app.is_staff', true) = 'true');
      end if;
      if not exists (select 1 from pg_policies where tablename = 'report_events' and policyname = 'report_events_owner_select') then
        create policy report_events_owner_select on report_events for select
          using (
            exists (
              select 1 from reports r
              where r.id = report_events.report_id
                and r.citizen_id = nullif(current_setting('app.citizen_id', true), '')::uuid
            )
          );
      end if;
    end $$
  `;
}

async function accountTables(sql: TransactionSql) {
  // Citizen accounts, the same tables as in init.sql.
  await sql`
    create table if not exists citizen_users (
      id uuid primary key default gen_random_uuid(),
      email_hash text not null unique,
      email text not null,
      password_hash text not null,
      email_verified_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )
  `;
  await sql`
    create table if not exists citizen_signups (
      id uuid primary key default gen_random_uuid(),
      email_hash text not null,
      email text not null,
      password_hash text not null,
      token_hash text not null unique,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `;
  await sql`create index if not exists citizen_signups_email_idx on citizen_signups (email_hash)`;
  await sql`
    create table if not exists citizen_sessions (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references citizen_users (id) on delete cascade,
      token_hash text not null unique,
      created_at timestamptz not null default now(),
      last_active_at timestamptz not null default now(),
      idle_expires_at timestamptz not null,
      expires_at timestamptz not null
    )
  `;
  await sql`create index if not exists citizen_sessions_user_idx on citizen_sessions (user_id)`;
  // Sessions opened before the one hour idle limit still carry a week. Cut them down.
  await sql`
    update citizen_sessions
    set idle_expires_at = last_active_at + interval '1 hour'
    where idle_expires_at > last_active_at + interval '1 hour'
  `;
  await sql`
    create table if not exists citizen_password_resets (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references citizen_users (id) on delete cascade,
      token_hash text not null unique,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `;
  await sql`create index if not exists citizen_password_resets_user_idx on citizen_password_resets (user_id)`;

  // Two-step sign in with an authenticator app, the same as in init.sql.
  for (const table of ["citizen_users", "staff_users"]) {
    await sql`
      alter table ${sql(table)}
        add column if not exists totp_secret text,
        add column if not exists totp_enabled_at timestamptz,
        add column if not exists totp_last_step bigint,
        add column if not exists recovery_codes text[] not null default '{}'
    `;
  }
  await sql`
    create table if not exists login_challenges (
      id uuid primary key default gen_random_uuid(),
      token_hash text not null unique,
      account_type text not null check (account_type in ('citizen', 'staff')),
      user_id uuid not null,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `;
  await sql`create index if not exists login_challenges_expires_idx on login_challenges (expires_at)`;

  // Social sign in (Google, Facebook, GitHub) for citizen accounts, the same as in init.sql.
  // OAuth-only citizens have password_hash = null until they choose a password.
  await sql`alter table citizen_users alter column password_hash drop not null`;
  await sql`
    create table if not exists citizen_identities (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references citizen_users (id) on delete cascade,
      provider text not null check (provider in ('google', 'facebook', 'github')),
      provider_user_hash text not null,
      provider_email text,
      created_at timestamptz not null default now(),
      unique (provider, provider_user_hash),
      unique (user_id, provider)
    )
  `;
  await sql`create index if not exists citizen_identities_user_idx on citizen_identities (user_id)`;
  await sql`
    create table if not exists oauth_states (
      id uuid primary key default gen_random_uuid(),
      state_hash text not null unique,
      cookie_hash text not null,
      provider text not null check (provider in ('google', 'facebook', 'github')),
      mode text not null check (mode in ('login', 'link')),
      user_id uuid references citizen_users (id) on delete cascade,
      code_verifier text not null,
      next_path text not null default '/',
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `;
  await sql`create index if not exists oauth_states_expires_idx on oauth_states (expires_at)`;
  await sql`
    create table if not exists oauth_pending_links (
      id uuid primary key default gen_random_uuid(),
      token_hash text not null unique,
      user_id uuid not null references citizen_users (id) on delete cascade,
      provider text not null check (provider in ('google', 'facebook', 'github')),
      provider_user_hash text not null,
      provider_email text,
      next_path text not null default '/',
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )
  `;
  await sql`create index if not exists oauth_pending_links_expires_idx on oauth_pending_links (expires_at)`;

  // What the removed second login step left behind.
  await sql`drop table if exists staff_mfa_credentials`;
  await sql`drop table if exists staff_recovery_codes`;
  await sql`
    alter table staff_sessions
      drop column if exists mfa_verified,
      drop column if exists challenge,
      drop column if exists challenge_expires_at
  `;

  await sql`create index if not exists staff_rate_limits_last_idx on staff_rate_limits (last_attempt_at)`;
  // The last sign in of each staff account, for /admin (see init.sql).
  await sql`
    create index if not exists staff_audit_login_idx on staff_audit_log (actor_id, created_at desc)
    where action = 'auth.login' and status = 'success'
  `;
}

async function reportTables(sql: TransactionSql) {
  // Both tables before the long work below. Otherwise a busy photo table is noticed only after it,
  // and every new try starts that work again while the visitors wait.
  await sql`lock table reports, report_photos in access exclusive mode`;

  // The encrypted location column.
  await sql`alter table reports add column if not exists location text`;

  // A repeated report points at the first one of its group.
  await sql`
    alter table reports
      add column if not exists duplicate_of uuid references reports (id) on delete set null
  `;
  await sql`create index if not exists reports_duplicate_idx on reports (duplicate_of)`;

  // Who reported it, for citizens who were signed in. citizen_users already exists by here.
  await sql`
    alter table reports
      add column if not exists citizen_id uuid references citizen_users (id) on delete set null
  `;
  await sql`create index if not exists reports_citizen_idx on reports (citizen_id)`;

  // The map cell, for the duplicate check (see init.sql and src/features/reports/cells.ts).
  // Adding it rewrites the table once and blocks new reports meanwhile: about 6 s per 1M reports.
  await sql`
    alter table reports add column if not exists cell bigint generated always as (
      (round(ST_Y(geom)::numeric, 3) * 1000)::bigint * 1000000 + (round(ST_X(geom)::numeric, 3) * 1000)::bigint
    ) stored
  `;
  await sql`
    create index if not exists reports_open_cell_idx on reports (category, cell)
    where status in ('nou', 'in_lucru')
  `;

  await resetAccess(sql);
}

async function main() {
  await step(accountTables);
  await step(reportTables);

  // Only this script can actually set app_data's password, from a secret never committed.
  // Skipped, not failed, when it's missing — a later, unrelated migration shouldn't need it
  // just because nobody has generated it yet. ALTER ROLE takes no bind parameter for the
  // password, so quote_literal builds one safely instead of splicing the value in by hand.
  const password = process.env.APP_DB_PASSWORD;
  if (password) {
    await step(async (sql) => {
      const [{ quoted }] = await sql<{ quoted: string }[]>`
        select quote_literal(${password}) as quoted
      `;
      await sql.unsafe(`alter role app_data password ${quoted}`);
    });
    console.log("app_data password set from APP_DB_PASSWORD.");
  } else {
    console.log("APP_DB_PASSWORD is not set — app_data has no usable password yet.");
  }

  // Only the rows still left to encrypt, picked out in SQL. Reading every report, and then each
  // one's photo with its own query, took seconds at 1M reports for the reports alone and would
  // take hours with the photos. 'enc:v1:' is the encrypted text prefix (see crypto.ts).
  const reports = await step((sql) => sql`
    select id, description, location, ST_Y(geom) as lat, ST_X(geom) as lng from reports
    where location is null or left(description, 7) <> 'enc:v1:'
  `);

  let changed = 0;
  for (const r of reports) {
    const needText = !isEncryptedText(r.description);
    const needLocation = !r.location;
    if (!needText && !needLocation) continue;

    await step(async (tx) => {
      if (needText) {
        await tx`
          update reports set description = ${encryptText(r.description, `report:${r.id}:description`)}
          where id = ${r.id}
        `;
      }
      // The exact point moves into the encrypted column, geom keeps it rounded.
      if (needLocation) {
        await tx`
          update reports
          set location = ${encryptText(`${r.lat},${r.lng}`, `report:${r.id}:location`)},
              geom = ST_SetSRID(ST_MakePoint(${coarse(r.lng)}, ${coarse(r.lat)}), 4326)
          where id = ${r.id}
        `;
      }
    });
    changed++;
  }

  // Photos still saved as plain webp. An encrypted photo starts with the byte 1 (see crypto.ts).
  const plainPhotos = await step((sql) => sql`
    select report_id, data from report_photos
    where substring(data from 1 for 1) <> decode('01', 'hex')
  `);
  for (const p of plainPhotos) {
    if (isEncryptedBytes(p.data)) continue;
    await step((sql) => sql`
      update report_photos set data = ${encryptBytes(p.data, `report:${p.report_id}:photo`)}
      where report_id = ${p.report_id}
    `);
  }

  await step((sql) => sql`alter table reports alter column location set not null`);
  console.log(`${changed} reports and ${plainPhotos.length} photos encrypted now.`);

  // Fingerprints for photos saved before they existed. A photo that can't be decrypted with
  // this .env's key is left without one instead of stopping the whole migration.
  await step((sql) => sql`alter table report_photos add column if not exists sha256 text`);
  const unhashed = await step((sql) => sql`select report_id, data from report_photos where sha256 is null`);
  let hashed = 0;
  for (const p of unhashed) {
    let sha256: string;
    try {
      sha256 = photoFingerprint(decryptBytes(p.data, `report:${p.report_id}:photo`));
    } catch {
      console.log(`photo of ${p.report_id} could not be decrypted, left without a fingerprint.`);
      continue;
    }
    await step((sql) => sql`update report_photos set sha256 = ${sha256} where report_id = ${p.report_id}`);
    hashed++;
  }
  console.log(`${unhashed.length} photos without a fingerprint, ${hashed} done now.`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
