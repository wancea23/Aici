import "server-only";
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import sql from "@/server/db/owner";
import { OAUTH_LINK_COOKIE, OAUTH_STATE_COOKIE } from "@/server/security/cookie";
import { decryptText, emailIndex, encryptText } from "@/server/security/crypto";
import { newToken, sha256 } from "@/server/security/tokens";
import { createPkce, type OAuthProvider } from "@/features/oauth/providers";
import { canUnlinkProvider, maskEmail } from "@/features/oauth/decision";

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
export async function consumeOAuthState(
  provider: OAuthProvider,
  rawState: string | null
): Promise<ConsumedOAuthState | null> {
  const cookieToken = (await cookies()).get(OAUTH_STATE_COOKIE)?.value ?? "";
  await setEphemeralCookie(OAUTH_STATE_COOKIE, "", 0);

  if (!rawState || !tokenShape.test(rawState) || !tokenShape.test(cookieToken)) {
    return null;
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
  if (!row) return null;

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
  providerEmail: string | null;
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
  providerEmail: string | null;
  nextPath: string;
}) {
  const id = randomUUID();
  const { token, hash } = newToken();
  const sealedEmail = input.providerEmail ? encryptText(input.providerEmail, `oauth-link:${id}:email`) : null;

  await sql.begin(async (tx) => {
    await tx`delete from oauth_pending_links where user_id = ${input.userId} or expires_at <= now()`;
    await tx`
      insert into oauth_pending_links (
        id, token_hash, user_id, provider, provider_user_hash, provider_email, next_path, expires_at
      )
      values (
        ${id}, ${hash}, ${input.userId}, ${input.provider}, ${input.providerUserHash}, ${sealedEmail},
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
    provider_email: string | null;
    next_path: string;
    account_email: string;
    password_hash: string | null;
    two_factor: boolean;
  }[]>`
    select l.id, l.user_id, l.provider, l.provider_user_hash, l.provider_email, l.next_path,
           u.email as account_email, u.password_hash, u.totp_enabled_at is not null as two_factor
    from oauth_pending_links l
    join citizen_users u on u.id = l.user_id
    where l.token_hash = ${sha256(token)} and l.expires_at > now()
  `;
  if (!row) return null;

  const accountEmail = decryptText(row.account_email, `citizen:${row.user_id}:email`);
  const providerEmail = row.provider_email ? decryptText(row.provider_email, `oauth-link:${row.id}:email`) : null;
  return {
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    providerUserHash: row.provider_user_hash,
    providerEmail,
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

export async function completePendingLink(
  linkId: string
): Promise<"linked" | "expired" | "linked_to_other" | "provider_already_bound"> {
  const outcome = await sql.begin(async (tx) => {
    const [pending] = await tx<{
      id: string;
      user_id: string;
      provider: OAuthProvider;
      provider_user_hash: string;
      provider_email: string | null;
    }[]>`
      delete from oauth_pending_links
      where id = ${linkId} and expires_at > now()
      returning id, user_id, provider, provider_user_hash, provider_email
    `;
    if (!pending) return "expired" as const;

    const plainProviderEmail = pending.provider_email
      ? decryptText(pending.provider_email, `oauth-link:${pending.id}:email`)
      : null;

    const [bySubject] = await tx<{ user_id: string }[]>`
      select user_id from citizen_identities
      where provider = ${pending.provider} and provider_user_hash = ${pending.provider_user_hash}
    `;
    if (bySubject) {
      return bySubject.user_id === pending.user_id ? ("linked" as const) : ("linked_to_other" as const);
    }

    const [byProvider] = await tx<{ id: string }[]>`
      select id from citizen_identities
      where user_id = ${pending.user_id} and provider = ${pending.provider}
    `;
    if (byProvider) return "provider_already_bound" as const;

    const identityId = randomUUID();
    const sealedEmail = plainProviderEmail ? encryptText(plainProviderEmail, `identity:${identityId}:email`) : null;
    await tx`
      insert into citizen_identities (id, user_id, provider, provider_user_hash, provider_email)
      values (${identityId}, ${pending.user_id}, ${pending.provider}, ${pending.provider_user_hash}, ${sealedEmail})
    `;
    return "linked" as const;
  });

  await setEphemeralCookie(OAUTH_LINK_COOKIE, "", 0);
  return outcome;
}

export async function findIdentityUser(
  provider: OAuthProvider,
  providerUserHash: string
): Promise<{ id: string; twoFactor: boolean } | null> {
  const [row] = await sql<{ id: string; two_factor: boolean }[]>`
    select u.id, u.totp_enabled_at is not null as two_factor
    from citizen_identities i
    join citizen_users u on u.id = i.user_id
    where i.provider = ${provider} and i.provider_user_hash = ${providerUserHash}
  `;
  return row ? { id: row.id, twoFactor: row.two_factor } : null;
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
  providerEmail: string | null;
}): Promise<{ id: string } | "email_exists"> {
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
    if (!created) return "email_exists" as const;

    const identityId = randomUUID();
    const sealedProviderEmail = input.providerEmail
      ? encryptText(input.providerEmail, `identity:${identityId}:email`)
      : null;
    await tx`
      insert into citizen_identities (id, user_id, provider, provider_user_hash, provider_email)
      values (${identityId}, ${userId}, ${input.provider}, ${input.providerUserHash}, ${sealedProviderEmail})
    `;
    return { id: userId };
  });
}

export async function linkIdentityDirect(input: {
  userId: string;
  provider: OAuthProvider;
  providerUserHash: string;
  providerEmail: string | null;
}): Promise<"linked" | "already_self" | "linked_to_other" | "provider_already_bound"> {
  return sql.begin(async (tx) => {
    const [bySubject] = await tx<{ user_id: string }[]>`
      select user_id from citizen_identities
      where provider = ${input.provider} and provider_user_hash = ${input.providerUserHash}
    `;
    if (bySubject) {
      return bySubject.user_id === input.userId ? ("already_self" as const) : ("linked_to_other" as const);
    }

    const [byProvider] = await tx<{ id: string }[]>`
      select id from citizen_identities
      where user_id = ${input.userId} and provider = ${input.provider}
    `;
    if (byProvider) return "provider_already_bound" as const;

    const identityId = randomUUID();
    const sealedEmail = input.providerEmail
      ? encryptText(input.providerEmail, `identity:${identityId}:email`)
      : null;
    await tx`
      insert into citizen_identities (id, user_id, provider, provider_user_hash, provider_email)
      values (${identityId}, ${input.userId}, ${input.provider}, ${input.providerUserHash}, ${sealedEmail})
    `;
    return "linked" as const;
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
    return "unlinked" as const;
  });
}
