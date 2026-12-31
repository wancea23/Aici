import "server-only";
import { cookies } from "next/headers";
import sql, { type Db } from "@/server/db/owner";
import { challengeCookie } from "@/server/security/cookie";
import { newToken, sha256 } from "@/server/security/tokens";
import type { AccountKind } from "@/features/two-factor/store";

// After a right password on an account with two-step sign in, the browser gets this instead
// of a session: a token that only lets it send the code, for 5 minutes. Then the password again.
const CHALLENGE_SEC = 5 * 60;

const tokenShape = /^[A-Za-z0-9_-]{43}$/;

async function setCookie(kind: AccountKind, value: string, maxAge: number) {
  (await cookies()).set(challengeCookie(kind), value, {
    httpOnly: true,
    // Lax for citizens: they also get here from Google's page, and then the browser leaves a Strict
    // cookie out of the next page, which shows the password form again instead of the code
    sameSite: kind === "citizen" ? "lax" : "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge,
  });
}

// Saves the step and returns what gives the browser its cookie. Inside a transaction (db) that has
// to wait for the commit.
export async function openLoginChallenge(kind: AccountKind, userId: string, db: Db = sql) {
  const { token, hash } = newToken();
  // Old rows of everybody. One that another request is using right now stays for the next time:
  // this runs while an account is locked, and waiting for a second one could end in a deadlock.
  await db`
    delete from login_challenges where id in (
      select id from login_challenges where expires_at <= now() for update skip locked
    )
  `;
  await db`
    insert into login_challenges (token_hash, account_type, user_id, expires_at)
    values (${hash}, ${kind}, ${userId}, now() + ${CHALLENGE_SEC}::int * interval '1 second')
  `;
  return () => setCookie(kind, token, CHALLENGE_SEC);
}

export async function startLoginChallenge(kind: AccountKind, userId: string) {
  const giveCookie = await openLoginChallenge(kind, userId);
  await giveCookie();
}

export async function currentLoginChallenge(kind: AccountKind): Promise<{ id: string; userId: string } | null> {
  const token = (await cookies()).get(challengeCookie(kind))?.value;
  if (!token || !tokenShape.test(token)) return null;
  const [row] = await sql<{ id: string; user_id: string }[]>`
    select id, user_id from login_challenges
    where token_hash = ${sha256(token)} and account_type = ${kind} and expires_at > now()
  `;
  return row ? { id: row.id, userId: row.user_id } : null;
}

// Works once: of two requests with right codes, only the one that deletes the row goes on.
// Inside a transaction (tx) the cookie stays, the caller clears it after the commit.
export async function finishLoginChallenge(kind: AccountKind, id: string, tx?: Db) {
  const [row] = await (tx ?? sql)`delete from login_challenges where id = ${id} and expires_at > now() returning id`;
  if (!tx) await clearLoginChallenge(kind);
  return Boolean(row);
}

export async function clearLoginChallenge(kind: AccountKind) {
  await setCookie(kind, "", 0);
}
