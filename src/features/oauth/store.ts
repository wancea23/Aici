import "server-only";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import type { Sql } from "postgres";
import sql from "@/server/db/owner";
import { CITIZEN_COOKIE, OAUTH_LINK_COOKIE, OAUTH_STATE_COOKIE } from "@/server/security/cookie";
import { decryptText, emailIndex, encryptText } from "@/server/security/crypto";
import { newToken, sha256 } from "@/server/security/tokens";
import { createPkce, type OAuthProvider } from "@/features/oauth/providers";
import { canUnlinkProvider, maskEmail } from "@/features/oauth/decision";
import { endOtherCitizenSessions, openCitizenSession } from "@/features/citizens/session";
import { openLoginChallenge } from "@/features/two-factor/challenge";

const STATE_TTL_SEC = 10 * 60;
const LINK_TTL_SEC = 10 * 60;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;

// SameSite=Lax (not Strict) is required so the browser sends the binding cookie on the
// top-level GET redirect returning from Google, Facebook, or GitHub.
async function setEphemeralCookie(name: string, value: string, maxAge: number) {
  (await cookies()).set(name, value, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge,
  });
}

export type ConsumedOAuthState = {
  mode: "login" | "link";
  userId: string | null;
  codeVerifier: string;
  nextPath: string;
};

export async function startOAuthFlow(input: {
  provider: OAuthProvider;
  mode: "login" | "link";
  userId: string | null;
  nextPath: string;
}): Promise<{ state: string; codeChallenge: string }> {
  const id = randomUUID();
  const state = newToken();
  const binding = newToken();
  const pkce = createPkce();

  await sql`delete from oauth_states where expires_at <= now()`;
  await sql`
    insert into oauth_states (
      id, state_hash, cookie_hash, provider, mode, user_id, code_verifier, next_path, expires_at
    )
    values (
      ${id}, ${state.hash}, ${binding.hash}, ${input.provider}, ${input.mode}, ${input.userId},
      ${encryptText(pkce.verifier, `oauth-state:${id}:verifier`)}, ${input.nextPath},
      now() + ${STATE_TTL_SEC}::int * interval '1 second'
    )
  `;
  await setEphemeralCookie(OAUTH_STATE_COOKIE, binding.token, STATE_TTL_SEC);
  return { state: state.token, codeChallenge: pkce.challenge };
}

// Atomically consumes the one-time OAuth state and verifies it matches the browser's binding
// cookie and the callback provider. Blocks login CSRF, replay, and provider mix-up attacks.
// "not_started": no state or cookie of ours at all, "invalid": they match no sign in that is open.
export async function consumeOAuthState(
  provider: OAuthProvider,
  rawState: string | null
): Promise<ConsumedOAuthState | "not_started" | "invalid"> {
  const cookieToken = (await cookies()).get(OAUTH_STATE_COOKIE)?.value ?? "";
  if (!rawState || !tokenShape.test(rawState) || !tokenShape.test(cookieToken)) {
    return "not_started";
  }

  const [row] = await sql<{
    id: string;
    mode: "login" | "link";
    user_id: string | null;
    code_verifier: string;
    next_path: string;
  }[]>`
    delete from oauth_states
    where state_hash = ${sha256(rawState)}
      and cookie_hash = ${sha256(cookieToken)}
      and provider = ${provider}
      and expires_at > now()
    returning id, mode, user_id, code_verifier, next_path
  `;
  // The cookie stays: it may belong to a newer tab, where the person can still finish.
  if (!row) return "invalid";
  await setEphemeralCookie(OAUTH_STATE_COOKIE, "", 0);

  return {
    mode: row.mode,
    userId: row.user_id,
    codeVerifier: decryptText(row.code_verifier, `oauth-state:${row.id}:verifier`),
    nextPath: row.next_path,
  };
}

export type PendingLink = {
  id: string;
  userId: string;
  provider: OAuthProvider;
  providerUserHash: string;
  nextPath: string;
  accountEmail: string;
  maskedEmail: string;
  passwordHash: string | null;
  twoFactor: boolean;
};

export async function startPendingLink(input: {
  userId: string;
  provider: OAuthProvider;
  providerUserHash: string;
  nextPath: string;
}) {
  const id = randomUUID();
  const { token, hash } = newToken();

  await sql.begin(async (tx) => {
    await tx`delete from oauth_pending_links where user_id = ${input.userId} or expires_at <= now()`;
    await tx`
      insert into oauth_pending_links (
        id, token_hash, user_id, provider, provider_user_hash, next_path, expires_at
      )
      values (
        ${id}, ${hash}, ${input.userId}, ${input.provider}, ${input.providerUserHash},
        ${input.nextPath}, now() + ${LINK_TTL_SEC}::int * interval '1 second'
      )
    `;
  });
  await setEphemeralCookie(OAUTH_LINK_COOKIE, token, LINK_TTL_SEC);
}

export async function currentPendingLink(): Promise<PendingLink | null> {
  const token = (await cookies()).get(OAUTH_LINK_COOKIE)?.value;
  if (!token || !tokenShape.test(token)) return null;

  const [row] = await sql<{
    id: string;
    user_id: string;
    provider: OAuthProvider;
    provider_user_hash: string;
    next_path: string;
    account_email: string;
    password_hash: string | null;
    two_factor: boolean;
  }[]>`
    select l.id, l.user_id, l.provider, l.provider_user_hash, l.next_path,
           u.email as account_email, u.password_hash, u.totp_enabled_at is not null as two_factor
    from oauth_pending_links l
    join citizen_users u on u.id = l.user_id
    where l.token_hash = ${sha256(token)} and l.expires_at > now()
  `;
  if (!row) return null;

  const accountEmail = decryptText(row.account_email, `citizen:${row.user_id}:email`);
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    providerUserHash: row.provider_user_hash,
    nextPath: row.next_path,
    accountEmail,
    maskedEmail: maskEmail(accountEmail),
    passwordHash: row.password_hash,
    twoFactor: row.two_factor,
  };
}

export async function clearPendingLink() {
  const token = (await cookies()).get(OAUTH_LINK_COOKIE)?.value;
  if (token && tokenShape.test(token)) {
    await sql`delete from oauth_pending_links where token_hash = ${sha256(token)}`;
  }
  await setEphemeralCookie(OAUTH_LINK_COOKIE, "", 0);
}

// First in every transaction that connects a login or opens an account through one. A password
// reset, a disconnect and turning on two-step sign in lock the same row: one that is just being
// saved is waited for and seen here, one that comes later waits and ends what was made here.
async function lockAccount(tx: Sql, userId: string) {
  const [account] = await tx<{ two_factor: boolean }[]>`
    select totp_enabled_at is not null as two_factor from citizen_users where id = ${userId} for share
  `;
  return account;
}

// Insert first and ask why it was refused after. With a look before the insert, two requests at the
// same moment both saw nothing, and the second one ended in a server error.
async function addIdentity(
  db: Sql,
  input: { userId: string; provider: OAuthProvider; providerUserHash: string }
): Promise<"linked" | "already_self" | "linked_to_other" | "provider_already_bound"> {
  const [added] = await db`
    insert into citizen_identities (user_id, provider, provider_user_hash)
    values (${input.userId}, ${input.provider}, ${input.providerUserHash})
    on conflict do nothing
    returning id
  `;
  if (added) return "linked";

  const [bySubject] = await db<{ user_id: string }[]>`
    select user_id from citizen_identities
    where provider = ${input.provider} and provider_user_hash = ${input.providerUserHash}
  `;
  if (!bySubject) return "provider_already_bound";
  return bySubject.user_id === input.userId ? "already_self" : "linked_to_other";
}

export async function completePendingLink(
  linkId: string,
  userId: string
): Promise<"linked" | "expired" | "linked_to_other" | "provider_already_bound"> {
  const outcome = await sql.begin(async (tx) => {
    await lockAccount(tx, userId);
    const [pending] = await tx<{ user_id: string; provider: OAuthProvider; provider_user_hash: string }[]>`
      delete from oauth_pending_links
      where id = ${linkId} and expires_at > now()
      returning user_id, provider, provider_user_hash
    `;
    if (!pending) return "expired" as const;

    const added = await addIdentity(tx, {
      userId: pending.user_id,
      provider: pending.provider,
      providerUserHash: pending.provider_user_hash,
    });
    return added === "already_self" ? ("linked" as const) : added;
  });

  await setEphemeralCookie(OAUTH_LINK_COOKIE, "", 0);
  return outcome;
}

// Opens an account through a connected login: "session", or "code" when two-step sign in is on and
// the code was not checked yet (codeDone). Null when that login was disconnected meanwhile. The
// browser gets its cookie last, so an error on the way leaves it with nothing.
export async function startSocialSession(
  userId: string,
  provider: OAuthProvider,
  providerUserHash: string,
  codeDone = false
): Promise<"session" | "code" | null> {
  const opened = await sql.begin(async (tx) => {
    const account = await lockAccount(tx, userId);
    const [login] = await tx`
      select 1 from citizen_identities
      where user_id = ${userId} and provider = ${provider} and provider_user_hash = ${providerUserHash}
    `;
    if (!account || !login) return null;
    if (account.two_factor && !codeDone) {
      return { step: "code" as const, giveCookie: await openLoginChallenge("citizen", userId, tx) };
    }
    return { step: "session" as const, giveCookie: await openCitizenSession(userId, tx) };
  });
  if (!opened) return null;
  await opened.giveCookie();
  return opened.step;
}

export async function findIdentityUser(
  provider: OAuthProvider,
  providerUserHash: string
): Promise<{ id: string } | null> {
  const [row] = await sql<{ id: string }[]>`
    select user_id as id from citizen_identities
    where provider = ${provider} and provider_user_hash = ${providerUserHash}
  `;
  return row ?? null;
}

export async function findEmailOwnerForOAuth(
  email: string,
  provider: OAuthProvider
): Promise<{ id: string; localAuth: boolean; alreadyHasProvider: boolean } | null> {
  const [row] = await sql<{ id: string; local_auth: boolean; already_has_provider: boolean }[]>`
    select u.id,
           u.password_hash is not null as local_auth,
           exists (
             select 1 from citizen_identities i
             where i.user_id = u.id and i.provider = ${provider}
           ) as already_has_provider
    from citizen_users u
    where u.email_hash = ${emailIndex(email)}
  `;
  return row
    ? { id: row.id, localAuth: row.local_auth, alreadyHasProvider: row.already_has_provider }
    : null;
}

export async function createOAuthCitizen(input: {
  email: string;
  provider: OAuthProvider;
  providerUserHash: string;
}): Promise<{ id: string } | "exists"> {
  const eHash = emailIndex(input.email);
  return sql.begin(async (tx) => {
    // Discard any unconfirmed password signups for this email so a stale verification link
    // can never collide with or take over the newly created account.
    await tx`delete from citizen_signups where email_hash = ${eHash}`;

    const userId = randomUUID();
    const [created] = await tx<{ id: string }[]>`
      insert into citizen_users (id, email_hash, email, password_hash)
      values (${userId}, ${eHash}, ${encryptText(input.email, `citizen:${userId}:email`)}, null)
      on conflict (email_hash) do nothing
      returning id
    `;
    if (!created) return "exists" as const;

    const added = await addIdentity(tx, { userId, provider: input.provider, providerUserHash: input.providerUserHash });
    if (added !== "linked") {
      // another tab made the account a moment ago, under another email
      await tx`delete from citizen_users where id = ${userId}`;
      return "exists" as const;
    }
    return { id: userId };
  });
}

// From the profile. The password was asked before the trip to the provider, and a reset in between
// ended the session that asked. So that session has to be there still, looked up after the lock.
export async function linkIdentityDirect(input: { userId: string; provider: OAuthProvider; providerUserHash: string }) {
  const token = (await cookies()).get(CITIZEN_COOKIE)?.value ?? "";
  return sql.begin(async (tx) => {
    await lockAccount(tx, input.userId);
    const [session] = await tx`
      select 1 from citizen_sessions where user_id = ${input.userId} and token_hash = ${sha256(token)}
    `;
    return session ? addIdentity(tx, input) : ("session_required" as const);
  });
}

export type LinkedIdentity = {
  provider: OAuthProvider;
  linkedAt: string;
};

export async function listCitizenIdentities(userId: string): Promise<LinkedIdentity[]> {
  const rows = await sql<{ provider: OAuthProvider; created_at: string }[]>`
    select provider, created_at from citizen_identities
    where user_id = ${userId}
    order by created_at
  `;
  return rows.map((r) => ({ provider: r.provider, linkedAt: new Date(r.created_at).toISOString() }));
}

// Signs the other devices out too: whoever came in with the provider's account may still be there.
// All or nothing, because the second try after half of it would only hear "not connected".
export async function unlinkIdentity(
  userId: string,
  provider: OAuthProvider
): Promise<"unlinked" | "not_linked" | "last_method"> {
  return sql.begin(async (tx) => {
    // Lock the account row so two concurrent unlink requests cannot both remove the last method.
    const [account] = await tx<{ has_password: boolean }[]>`
      select password_hash is not null as has_password
      from citizen_users where id = ${userId}
      for update
    `;
    if (!account) return "not_linked" as const;

    const linked = await tx<{ provider: OAuthProvider }[]>`
      select provider from citizen_identities where user_id = ${userId}
    `;
    if (!linked.some((row) => row.provider === provider)) return "not_linked" as const;

    if (!canUnlinkProvider({ hasPassword: account.has_password, linkedCount: linked.length })) {
      return "last_method" as const;
    }

    await tx`delete from citizen_identities where user_id = ${userId} and provider = ${provider}`;
    // a sign in through it may be waiting for the code right now
    await tx`delete from login_challenges where account_type = 'citizen' and user_id = ${userId}`;
    await endOtherCitizenSessions(userId, tx);
    return "unlinked" as const;
  });
}
