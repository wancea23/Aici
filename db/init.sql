create extension if not exists postgis;

-- Description and the exact location are encrypted by the app (AES-256-GCM, key in .env).
-- geom only keeps the point rounded to about 100 m, for map queries and duplicate checks.
create table if not exists reports (
  id uuid primary key default gen_random_uuid(),
  category text not null,
  description text not null default '',
  location text not null,
  status text not null default 'nou',
  geom geometry(Point, 4326) not null,
  -- Set when the report repeats an earlier one. It points at the first report of the group.
  duplicate_of uuid references reports (id) on delete set null,
  -- Who reported it, for citizens who were signed in. Null for anonymous reports; the
  -- foreign key to citizen_users is added further down, once that table exists.
  citizen_id uuid,
  created_at timestamptz not null default now(),
  -- The public map point (geom rounded to 3 decimals) as one number, lat*1000 then lng*1000,
  -- filled in by the database. The duplicate check looks reports up by it: under row-level
  -- security the geom index can't be used (see src/features/reports/cells.ts), this one can.
  cell bigint generated always as (
    (round(ST_Y(geom)::numeric, 3) * 1000)::bigint * 1000000 + (round(ST_X(geom)::numeric, 3) * 1000)::bigint
  ) stored
);

create index if not exists reports_geom_idx on reports using gist (geom);
-- Open reports by category and map cell, for the duplicate check (only open ones can match).
create index if not exists reports_open_cell_idx on reports (category, cell) where status in ('nou', 'in_lucru');
create index if not exists reports_created_idx on reports (created_at desc);
create index if not exists reports_duplicate_idx on reports (duplicate_of);
create index if not exists reports_citizen_idx on reports (citizen_id);

-- The cleaned webp of each report, encrypted. In the database for now, object storage later.
-- sha256 is the fingerprint of the cleaned photo before encryption, created_at the server
-- time it arrived. Together they are the evidence trail (see features/photos/fingerprint.ts).
create table if not exists report_photos (
  report_id uuid primary key references reports (id) on delete cascade,
  data bytea not null,
  sha256 text,
  created_at timestamptz not null default now()
);

-- app_data is the role the app's ordinary queries run as (see src/server/db/app.ts), instead of
-- the owner role used here and by db/migrate.ts. Row-level security is invisible to a
-- table's owner, so without this second role the policies below would enforce nothing. Its
-- login password is set separately, from APP_DB_PASSWORD, by db/migrate.ts — never here.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_data') then
    create role app_data login;
  end if;
end $$;

grant usage on schema public to app_data;
grant select, insert, update on reports to app_data;
grant select, insert on report_photos to app_data;

-- app_public is what app_data switches to for anonymous reads (the public map and the
-- duplicate check, see publicOnly in src/server/db/access.ts). It can only read the columns
-- those pages show, so a query that asks for the reporter or the exact location fails with
-- "permission denied" instead of quietly returning them.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_public') then
    create role app_public nologin;
  end if;
end $$;

grant app_public to app_data;
grant usage on schema public to app_public;
grant select (id, category, description, status, geom, duplicate_of, created_at, cell) on reports to app_public;

alter table reports enable row level security;
alter table report_photos enable row level security;

-- Facts the app sets per request, scoped to one transaction (see withAccess in
-- src/server/db/access.ts): app.citizen_id for a signed-in citizen, app.is_staff for an already
-- verified staff request, app.public_details mirroring the PUBLIC_DETAILS setting. Anonymous
-- means none of these were set, and current_setting(..., true) then reads as null, not an error.

do $$
begin
  -- Staff can do anything with reports, the same trust the app already gives them.
  if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_staff_all') then
    create policy reports_staff_all on reports for all
      using (current_setting('app.is_staff', true) = 'true')
      with check (current_setting('app.is_staff', true) = 'true');
  end if;

  -- A citizen can always see their own reports, rejected ones included.
  if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_owner_select') then
    create policy reports_owner_select on reports for select
      using (
        citizen_id is not null
        and citizen_id = nullif(current_setting('app.citizen_id', true), '')::uuid
      );
  end if;

  -- What the public map and the duplicate check already show anyone: open or resolved
  -- reports. A rejected one stays hidden unless you're staff or the one who reported it.
  if not exists (select 1 from pg_policies where tablename = 'reports' and policyname = 'reports_public_select') then
    create policy reports_public_select on reports for select
      using (status <> 'respins');
  end if;

  -- Anyone can create a report. A signed-in citizen can only claim their own id as the
  -- reporter; an anonymous submission must leave it null, never someone else's. A new
  -- report always starts as 'nou' and in no group, only staff move it from there.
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

  -- A photo is visible under the same rule the media route used to check by hand: staff see
  -- every photo, a citizen sees their own report's photo, and everyone else only while
  -- PUBLIC_DETAILS is on and the report was not rejected.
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

  -- A photo can only be attached to a report that is anonymous or belongs to the same
  -- citizen, so nobody can attach a photo to a report they do not own.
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
end $$;

-- Staff accounts, made by invitation only.
create table if not exists staff_users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  password_hash text not null,
  role text not null check (role in ('operator', 'admin')),
  is_active boolean not null default true,
  force_password_reset boolean not null default false,
  password_changed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists staff_users_email_idx on staff_users (lower(email));

-- The cookie holds the token, the database only its SHA-256.
create table if not exists staff_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references staff_users (id) on delete cascade,
  token_hash text not null unique,
  ip text,
  user_agent text,
  created_at timestamptz not null default now(),
  last_active_at timestamptz not null default now(),
  idle_expires_at timestamptz not null,
  expires_at timestamptz not null
);

create index if not exists staff_sessions_user_idx on staff_sessions (user_id);

-- Invitations and password reset links. Only the hash of the token is kept.
create table if not exists staff_credential_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references staff_users (id) on delete cascade,
  email text not null,
  token_hash text not null unique,
  token_type text not null check (token_type in ('invite', 'password_reset')),
  role text check (role in ('operator', 'admin')),
  created_by uuid references staff_users (id) on delete set null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists staff_rate_limits (
  rate_key text primary key,
  attempts integer not null default 0,
  first_attempt_at timestamptz not null default now(),
  last_attempt_at timestamptz not null default now(),
  next_allowed_at timestamptz
);

-- The cleanup of old rows (see rate-limit.ts) finds them through this instead of reading them all.
create index if not exists staff_rate_limits_last_idx on staff_rate_limits (last_attempt_at);

create table if not exists staff_audit_log (
  id bigint generated always as identity primary key,
  actor_id uuid references staff_users (id) on delete set null,
  action text not null,
  target_type text,
  target_id text,
  status text not null check (status in ('success', 'failure')),
  ip text,
  user_agent text,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists staff_audit_created_idx on staff_audit_log (created_at desc);
create index if not exists staff_audit_actor_idx on staff_audit_log (actor_id);
-- The last sign in of each account on /admin. Without it the whole log is read for every account
-- that never signed in, and the log only grows.
create index if not exists staff_audit_login_idx on staff_audit_log (actor_id, created_at desc)
  where action = 'auth.login' and status = 'success';

-- The audit log is append only.
create or replace function staff_audit_log_append_only() returns trigger as $$
begin
  raise exception 'staff_audit_log is append only';
end;
$$ language plpgsql;

create or replace trigger staff_audit_log_no_change
  before update or delete on staff_audit_log
  for each row execute function staff_audit_log_append_only();

create or replace trigger staff_audit_log_no_truncate
  before truncate on staff_audit_log
  for each statement execute function staff_audit_log_append_only();

-- Citizen accounts. A row only exists once the email is confirmed, see citizen_signups,
-- or when created through a verified OAuth provider (Google, Facebook, GitHub) where
-- password_hash stays null until the citizen chooses a password.
-- The email is encrypted by the app, email_hash is a keyed hash of it to look it up by.
create table if not exists citizen_users (
  id uuid primary key default gen_random_uuid(),
  email_hash text not null unique,
  email text not null,
  password_hash text,
  email_verified_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table citizen_users alter column password_hash drop not null;

-- Postgres has no "add constraint if not exists", so this is checked by hand.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'reports_citizen_id_fkey') then
    alter table reports
      add constraint reports_citizen_id_fkey
      foreign key (citizen_id) references citizen_users (id) on delete set null;
  end if;
end $$;

-- A sign up waiting for its email link, with the password chosen for it.
-- Deleted once it is used or expired.
create table if not exists citizen_signups (
  id uuid primary key default gen_random_uuid(),
  email_hash text not null,
  email text not null,
  password_hash text not null,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists citizen_signups_email_idx on citizen_signups (email_hash);

-- Like staff_sessions, without the address and browser. Nothing here needs them.
create table if not exists citizen_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references citizen_users (id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_active_at timestamptz not null default now(),
  idle_expires_at timestamptz not null,
  expires_at timestamptz not null
);

create index if not exists citizen_sessions_user_idx on citizen_sessions (user_id);

-- A link for a forgotten password. Only the hash of the token is kept, and using it deletes the row.
create table if not exists citizen_password_resets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references citizen_users (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists citizen_password_resets_user_idx on citizen_password_resets (user_id);

-- Two-step sign in with an authenticator app, optional, the same columns on both kinds of account.
-- totp_secret is encrypted by the app (crypto.ts); while totp_enabled_at is still null it belongs
-- to a setup waiting for its first code. totp_last_step is the last accepted 30 second step, so
-- each code works once. recovery_codes holds only SHA-256 hashes of the one-time backup codes.
alter table citizen_users
  add column if not exists totp_secret text,
  add column if not exists totp_enabled_at timestamptz,
  add column if not exists totp_last_step bigint,
  add column if not exists recovery_codes text[] not null default '{}';

alter table staff_users
  add column if not exists totp_secret text,
  add column if not exists totp_enabled_at timestamptz,
  add column if not exists totp_last_step bigint,
  add column if not exists recovery_codes text[] not null default '{}';

-- A right password on an account with two-step sign in, waiting for the code from the app.
-- The cookie holds the token, this table only its hash, like the sessions. Lasts 5 minutes.
create table if not exists login_challenges (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  account_type text not null check (account_type in ('citizen', 'staff')),
  user_id uuid not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists login_challenges_expires_idx on login_challenges (expires_at);

-- External sign-in providers linked to a citizen account (Google, Facebook, GitHub).
-- Lookups always use (provider, provider_user_hash), a keyed HMAC of the immutable provider
-- subject ID, never the email alone. OAuth access tokens are discarded right after sign in.
create table if not exists citizen_identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references citizen_users (id) on delete cascade,
  provider text not null check (provider in ('google', 'facebook', 'github')),
  provider_user_hash text not null,
  provider_email text,
  created_at timestamptz not null default now(),
  unique (provider, provider_user_hash),
  unique (user_id, provider)
);

create index if not exists citizen_identities_user_idx on citizen_identities (user_id);

-- Short-lived (10 min) one-time OAuth CSRF state + PKCE code_verifier, bound to a browser
-- cookie so login CSRF, replay and provider mix-up attacks are all blocked.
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
);

create index if not exists oauth_states_expires_idx on oauth_states (expires_at);

-- Holds a verified external identity waiting for the owner of an existing email+password
-- account to confirm with their password before linking (blocks OAuth pre-hijacking).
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
);

create index if not exists oauth_pending_links_expires_idx on oauth_pending_links (expires_at);

-- The history of a report: each status change and each message from the city hall.
-- The message is encrypted by the app, the citizen who reported it reads it on /profile.
create table if not exists report_events (
  id uuid primary key,
  report_id uuid not null references reports (id) on delete cascade,
  status text not null,
  previous_status text not null,
  note text,
  staff_id uuid references staff_users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists report_events_report_idx on report_events (report_id, created_at);

-- A line of history is never edited. Deleting the report still takes its history with it.
create or replace function report_events_append_only() returns trigger as $$
begin
  raise exception 'report_events is append only';
end;
$$ language plpgsql;

create or replace trigger report_events_no_change
  before update on report_events
  for each row execute function report_events_append_only();

grant select, insert on report_events to app_data;
alter table report_events enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where tablename = 'report_events' and policyname = 'report_events_staff') then
    create policy report_events_staff on report_events for all
      using (current_setting('app.is_staff', true) = 'true')
      with check (current_setting('app.is_staff', true) = 'true');
  end if;

  -- The citizen who reported it reads the history. Nobody else outside the city hall does.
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
end $$;
