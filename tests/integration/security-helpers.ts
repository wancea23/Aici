import { randomUUID } from "node:crypto";

// Shared by the security-*.integration.ts files: the address of the running build, seeded
// accounts with a session of their own, and a browser-like request.
export const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
export const ORIGIN = new URL(BASE_URL).origin;
const dbUrl = process.env.DATABASE_URL ?? "";

if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run security integration tests against Neon.");
}

export const loadOwner = () => import("../../src/server/db/owner");
export const loadCrypto = () => import("../../src/server/security/crypto");
export const loadTokens = () => import("../../src/server/security/tokens");
export const loadPassword = () => import("../../src/server/security/password");

export const PASSWORD = "o parolă destul de lungă pentru audit A!";

// Every test gets addresses of its own, so the rate limits of one never touch another.
export const testIp = () => `203.0.${Math.floor(Math.random() * 254) + 1}.${Math.floor(Math.random() * 254) + 1}`;

// The production build uses the __Host- name, next dev the plain one. Sending both works on either.
export const staffCookie = (token: string) => `__Host-aici_session=${token}; aici_session=${token}`;
export const citizenCookie = (token: string) => `__Host-aici_citizen=${token}; aici_citizen=${token}`;

export async function newStaff(role: "operator" | "admin" = "operator", password?: string) {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await loadPassword();
  const email = `sec-staff-${randomUUID().slice(0, 12)}@example.test`;
  const [row] = await sql<{ id: string }[]>`
    insert into staff_users (email, password_hash, role)
    values (${email}, ${password ? await hashPassword(password) : "no-login"}, ${role}) returning id
  `;
  return { id: row.id, email };
}

export async function newStaffSession(userId: string) {
  const { default: sql } = await loadOwner();
  const { token, hash } = (await loadTokens()).newToken();
  await sql`
    insert into staff_sessions (user_id, token_hash, idle_expires_at, expires_at)
    values (${userId}, ${hash}, now() + interval '30 minutes', now() + interval '12 hours')
  `;
  return { token, hash, cookie: staffCookie(token) };
}

export async function newCitizen(password?: string) {
  const { default: sql } = await loadOwner();
  const { emailIndex, encryptText } = await loadCrypto();
  const { hashPassword } = await loadPassword();
  const id = randomUUID();
  const email = `sec-${id.slice(0, 12)}@example.test`;
  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values (${id}, ${emailIndex(email)}, ${encryptText(email, `citizen:${id}:email`)},
            ${password ? await hashPassword(password) : null})
  `;
  return { id, email };
}

export async function newCitizenSession(userId: string) {
  const { default: sql } = await loadOwner();
  const { token, hash } = (await loadTokens()).newToken();
  await sql`
    insert into citizen_sessions (user_id, token_hash, idle_expires_at, expires_at)
    values (${userId}, ${hash}, now() + interval '1 hour', now() + interval '30 days')
  `;
  return { token, hash, cookie: citizenCookie(token) };
}

export async function newReport(citizenId: string | null, status = "nou", text = "descriere") {
  const { default: sql } = await loadOwner();
  const { encryptBytes, encryptText } = await loadCrypto();
  const { photoFingerprint } = await import("../../src/features/photos/fingerprint");
  const id = randomUUID();
  const photo = Buffer.from(`RIFF0000WEBP-test-${id}`);
  await sql`
    insert into reports (id, category, description, location, status, geom, citizen_id)
    values (${id}, 'groapa', ${encryptText(text, `report:${id}:description`)},
            ${encryptText("47.012345,28.854321", `report:${id}:location`)}, ${status},
            ST_SetSRID(ST_MakePoint(28.854, 47.012), 4326), ${citizenId})
  `;
  await sql`
    insert into report_photos (report_id, data, sha256)
    values (${id}, ${encryptBytes(photo, `report:${id}:photo`)}, ${photoFingerprint(photo)})
  `;
  return id;
}

// While run() goes on, the database refuses one kind of write, like a connection lost at that
// moment. what: "insert on staff_sessions", when: a condition on the new or old row.
export async function refusing(what: string, when: string, run: () => Promise<void>) {
  const { default: sql } = await loadOwner();
  await sql.unsafe(`
    create or replace function test_refuse() returns trigger language plpgsql as
      $$ begin raise exception 'refused by the test'; end $$;
    create trigger test_refuse before ${what} for each row when (${when}) execute function test_refuse();
  `);
  try {
    await run();
  } finally {
    await sql`drop function test_refuse cascade`;
  }
}

// Until so many requests wait for a lock in this database, or until enough() says to stop.
export async function waitForBlocked(count: number, enough = () => false) {
  const { default: sql } = await loadOwner();
  for (let i = 0; i < 1000 && !enough(); i++) {
    const [row] = await sql`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `;
    if (row.waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!enough()) throw new Error(`fewer than ${count} requests are waiting for a lock`);
}

// Two requests at the same moment, in the worst order every time: change() has done all its work on
// one account row but is not saved yet, so nobody else sees it. Then meanwhile() is sent, and as
// soon as it has answered or has to wait for that row, both go on. Gives back both answers.
export async function whileSaving<A, B>(table: string, id: string, change: () => Promise<A>, meanwhile: () => Promise<B>) {
  const { default: sql } = await loadOwner();
  // runs at the commit of change() and stops there as long as the test holds the lock
  await sql.unsafe(`
    create or replace function test_wait() returns trigger language plpgsql as
      $$ begin perform pg_advisory_xact_lock(1); return null; end $$;
    create constraint trigger test_wait after update on ${table} initially deferred
      for each row when (old.id = '${id}') execute function test_wait();
  `);
  try {
    const sent = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(1)`;
      const first = change();
      await waitForBlocked(1);
      let answered = false;
      const second = meanwhile().finally(() => { answered = true; });
      await waitForBlocked(2, () => answered);
      return { first, second };
    });
    return [await sent.first, await sent.second] as const;
  } finally {
    await sql`drop function test_wait cascade`;
  }
}

type Options = { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> };

// Like the site's own pages do it: same Origin, JSON body. Redirects are not followed.
export async function call(path: string, opts: Options = {}) {
  const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      ...(method === "GET" ? {} : { Origin: ORIGIN, "Content-Type": "application/json" }),
      "X-Forwarded-For": opts.ip ?? testIp(),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    redirect: "manual",
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {
    // a page or a plain text answer
  }
  return { status: res.status, text, data, headers: res.headers, location: res.headers.get("location") ?? "" };
}
