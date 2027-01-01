import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import sql from "@/server/db/owner";
import { SESSION_COOKIE } from "@/server/security/cookie";
import { newToken, sha256 } from "@/server/security/tokens";
import type { ClientInfo } from "@/server/http/request";

export type Role = "operator" | "admin";

export type StaffUser = {
  id: string;
  email: string;
  role: Role;
  forcePasswordReset: boolean;
};

export type Session = {
  id: string;
  expiresAt: Date;
};

export type SessionResult = { session: Session; user: StaffUser };

const IDLE_SEC = 30 * 60;
const ABSOLUTE_SEC = 12 * 60 * 60;

const tokenShape = /^[A-Za-z0-9_-]{43}$/;

// Saves the session and returns what gives the browser its cookie. Inside a transaction (db)
// that has to wait for the commit, or the browser could hold a cookie of a session nobody saved.
async function insertSession(db: typeof sql, userId: string, client: ClientInfo, keepExpiresAt?: Date) {
  const { token, hash } = newToken();
  const [row] = await db<{ expires_at: Date }[]>`
    with t as (
      select coalesce(${keepExpiresAt ?? null}::timestamptz, now() + ${ABSOLUTE_SEC}::int * interval '1 second') as expires_at
    )
    insert into staff_sessions (user_id, token_hash, ip, user_agent, idle_expires_at, expires_at)
    select ${userId}, ${hash}, ${client.ip}, ${client.userAgent},
           least(now() + ${IDLE_SEC}::int * interval '1 second', t.expires_at), t.expires_at
    from t
    returning expires_at
  `;
  return () => setSessionCookie(token, new Date(row.expires_at));
}

async function setSessionCookie(token: string, expiresAt: Date) {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
  });
}

// Overwritten with the same flags rather than deleted, or browsers keep a __Host- cookie.
export async function clearSessionCookie() {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
}

// After a correct password. Old expired rows of the same user are cleared on the way.
export async function openSession(userId: string, client: ClientInfo, db = sql) {
  await db`
    delete from staff_sessions
    where user_id = ${userId} and (expires_at <= now() or idle_expires_at <= now())
  `;
  return insertSession(db, userId, client);
}

// Every device is signed out, and so is a sign in that only waits for its 2FA code: that one was
// started with the password or the rights from before. Part of the transaction that changes them.
export async function endAllStaffSessions(tx: typeof sql, userId: string) {
  await tx`delete from staff_sessions where user_id = ${userId}`;
  await tx`delete from login_challenges where account_type = 'staff' and user_id = ${userId}`;
}

// After a password change: every other device is signed out and this one gets a fresh
// token, without stretching the 12 hour limit. Part of the transaction that saves the password.
// Null when this device was signed out in the meantime, for example because the owner turned
// two-step sign in on: it must not come back with a new session.
export async function replaceAllSessions(tx: typeof sql, userId: string, client: ClientInfo, current: Session) {
  const [own] = await tx`delete from staff_sessions where id = ${current.id} returning id`;
  if (!own) return null;
  await endAllStaffSessions(tx, userId);
  return insertSession(tx, userId, client, current.expiresAt);
}

// After two-step sign in is turned on: devices that got in with only the password are signed
// out, this one stays.
export async function endOtherStaffSessions(userId: string, db = sql) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? "";
  await db`delete from staff_sessions where user_id = ${userId} and token_hash <> ${sha256(token)}`;
}

export async function deleteCurrentSession() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token && tokenShape.test(token)) {
    await sql`delete from staff_sessions where token_hash = ${sha256(token)}`;
  }
}

async function validateSessionToken(token: string): Promise<SessionResult | null> {
  if (!tokenShape.test(token)) return null;

  const [row] = await sql`
    select s.id, s.expires_at,
           s.last_active_at < now() - interval '5 minutes' as stale,
           u.id as user_id, u.email, u.role, u.force_password_reset
    from staff_sessions s
    join staff_users u on u.id = s.user_id
    where s.token_hash = ${sha256(token)}
      and s.expires_at > now()
      and s.idle_expires_at > now()
      and u.is_active
  `;
  if (!row) return null;

  // The idle timer slides, but the row is written at most every 5 minutes.
  if (row.stale) {
    await sql`
      update staff_sessions
      set last_active_at = now(),
          idle_expires_at = least(now() + ${IDLE_SEC}::int * interval '1 second', expires_at)
      where id = ${row.id}
    `;
  }

  return {
    session: { id: row.id, expiresAt: new Date(row.expires_at) },
    user: {
      id: row.user_id,
      email: row.email,
      role: row.role,
      forcePasswordReset: row.force_password_reset,
    },
  };
}

// Checked against the database on every request, once per render thanks to cache().
export const currentSession = cache(async (): Promise<SessionResult | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? validateSessionToken(token) : null;
});
