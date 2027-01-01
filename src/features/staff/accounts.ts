import "server-only";
import sql, { type Db } from "@/server/db/owner";
import { appUrl } from "@/server/mail";
import { newToken, sha256 } from "@/server/security/tokens";
import { endAllStaffSessions, type Role } from "@/features/staff/session";

// From the c5 research: invitations last 48 hours, reset links 15 minutes.
const INVITE_HOURS = 48;
const RESET_MINUTES = 15;

export type TokenType = "invite" | "password_reset";

export type StaffAccount = {
  id: string;
  email: string;
  password_hash: string;
  role: Role;
  is_active: boolean;
  force_password_reset: boolean;
  // whether the sign in also asks for a code from an authenticator app
  two_factor: boolean;
};

export const roleLabels: Record<Role, string> = {
  operator: "Operator",
  admin: "Administrator",
};

export async function findStaffByEmail(email: string): Promise<StaffAccount | null> {
  const [row] = await sql<StaffAccount[]>`
    select id, email, password_hash, role, is_active, force_password_reset,
           totp_enabled_at is not null as two_factor
    from staff_users where lower(email) = lower(${email})
  `;
  return row ?? null;
}

export async function findStaffById(id: string, db: Db = sql): Promise<StaffAccount | null> {
  const [row] = await db<StaffAccount[]>`
    select id, email, password_hash, role, is_active, force_password_reset,
           totp_enabled_at is not null as two_factor
    from staff_users where id = ${id}
  `;
  return row ?? null;
}

// Who wrote each line of a report's history, for the panel.
export async function staffEmails(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<{ id: string; email: string }[]>`
    select id, email from staff_users where id in ${sql(ids)}
  `;
  return new Map(rows.map((r) => [r.id, r.email]));
}

// A new invitation replaces an older unused one for the same address.
export async function createInvite(email: string, role: Role, createdBy: string) {
  const { token, hash } = newToken();
  await sql.begin(async (tx) => {
    await tx`
      update staff_credential_tokens set consumed_at = now()
      where lower(email) = lower(${email}) and token_type = 'invite' and consumed_at is null
    `;
    await tx`
      insert into staff_credential_tokens (email, token_hash, token_type, role, created_by, expires_at)
      values (${email}, ${hash}, 'invite', ${role}, ${createdBy}, now() + ${INVITE_HOURS}::int * interval '1 hour')
    `;
  });
  return token;
}

// Same for reset links: the newest one is the only one that works.
export async function createResetLink(userId: string, email: string, createdBy: string) {
  const { token, hash } = newToken();
  await sql.begin(async (tx) => {
    await tx`
      update staff_credential_tokens set consumed_at = now()
      where user_id = ${userId} and token_type = 'password_reset' and consumed_at is null
    `;
    await tx`
      insert into staff_credential_tokens (user_id, email, token_hash, token_type, created_by, expires_at)
      values (${userId}, ${email}, ${hash}, 'password_reset', ${createdBy},
              now() + ${RESET_MINUTES}::int * interval '1 minute')
    `;
  });
  return token;
}

export type TokenRow = { id: string; user_id: string | null; email: string; role: Role | null };

// Looks a link up without using it, so the page can say early that it expired.
export async function findToken(token: string, type: TokenType): Promise<TokenRow | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [row] = await sql<TokenRow[]>`
    select id, user_id, email, role from staff_credential_tokens
    where token_hash = ${sha256(token)} and token_type = ${type}
      and consumed_at is null and expires_at > now()
  `;
  return row ?? null;
}

// Using the link and creating the account happen together, so a link works only once.
export async function acceptInvite(
  tokenId: string,
  email: string,
  role: Role,
  passwordHash: string
): Promise<{ id: string } | "used" | "exists"> {
  return sql.begin(async (tx) => {
    const [taken] = await tx`
      update staff_credential_tokens set consumed_at = now()
      where id = ${tokenId} and consumed_at is null and expires_at > now()
      returning id
    `;
    if (!taken) return "used" as const;
    const [existing] = await tx`select id from staff_users where lower(email) = lower(${email})`;
    if (existing) return "exists" as const;
    const [user] = await tx`
      insert into staff_users (email, password_hash, role) values (${email}, ${passwordHash}, ${role})
      returning id
    `;
    return { id: user.id as string };
  });
}

// A reset signs the person out everywhere.
export async function redeemReset(tokenId: string, userId: string, passwordHash: string) {
  return sql.begin(async (tx) => {
    const [taken] = await tx`
      update staff_credential_tokens set consumed_at = now()
      where id = ${tokenId} and consumed_at is null and expires_at > now()
      returning id
    `;
    if (!taken) return false;
    await tx`
      update staff_users
      set password_hash = ${passwordHash}, force_password_reset = false,
          password_changed_at = now(), updated_at = now()
      where id = ${userId}
    `;
    await endAllStaffSessions(tx, userId);
    return true;
  });
}

// Part of the transaction that also replaces the sessions. A reset link an admin made earlier may
// be in the wrong hands, which can be the very reason for the change, so it stops working too.
// False when the account no longer has the password that was checked, or was turned off: a reset
// saved in the meantime must not be overwritten by somebody who only knows the old password.
export async function changePassword(tx: Db, userId: string, checkedHash: string, passwordHash: string) {
  await tx`
    update staff_credential_tokens set consumed_at = now()
    where user_id = ${userId} and token_type = 'password_reset' and consumed_at is null
  `;
  const [changed] = await tx`
    update staff_users
    set password_hash = ${passwordHash}, force_password_reset = false,
        password_changed_at = now(), updated_at = now()
    where id = ${userId} and password_hash = ${checkedHash} and is_active
    returning id
  `;
  return Boolean(changed);
}

export type StaffAction = "deactivate" | "reactivate" | "role" | "force_reset" | "reset_2fa";

// Admin changes. Anything that changes what a person may do also ends their sessions.
// Returns false, changing nothing, when it would leave the site without any active admin.
export async function applyStaffAction(userId: string, action: StaffAction, role?: Role): Promise<boolean> {
  return sql.begin(async (tx) => {
    // The page already refuses changes to your own account, but two admins could remove each other
    // in the same moment. The lock makes the second one wait and then count again.
    if (action === "deactivate" || (action === "role" && role !== "admin")) {
      const admins = await tx`
        select id from staff_users where role = 'admin' and is_active order by id for no key update
      `;
      if (admins.length > 0 && admins.every((admin) => admin.id === userId)) return false;
    }
    switch (action) {
      case "deactivate":
        await tx`update staff_users set is_active = false, updated_at = now() where id = ${userId}`;
        break;
      case "reactivate":
        await tx`update staff_users set is_active = true, updated_at = now() where id = ${userId}`;
        break;
      case "role":
        await tx`update staff_users set role = ${role ?? "operator"}, updated_at = now() where id = ${userId}`;
        break;
      case "force_reset":
        await tx`update staff_users set force_password_reset = true, updated_at = now() where id = ${userId}`;
        break;
      // for someone who lost both the phone and the backup codes: they sign in with the
      // password again and can turn two-step sign in back on from their own account page
      case "reset_2fa":
        await tx`
          update staff_users
          set totp_secret = null, totp_enabled_at = null, totp_last_step = null,
              recovery_codes = '{}', updated_at = now()
          where id = ${userId}
        `;
        break;
    }
    if (action !== "reactivate") await endAllStaffSessions(tx, userId);
    return true;
  });
}

export type StaffListItem = {
  id: string;
  email: string;
  role: Role;
  isActive: boolean;
  forceReset: boolean;
  twoFactor: boolean;
  createdAt: string;
  lastLogin: string | null;
};

export async function listStaff(): Promise<StaffListItem[]> {
  const rows = await sql`
    select u.id, u.email, u.role, u.is_active, u.force_password_reset, u.created_at,
      u.totp_enabled_at is not null as two_factor,
      (select max(a.created_at) from staff_audit_log a
        where a.actor_id = u.id and a.action = 'auth.login' and a.status = 'success') as last_login
    from staff_users u
    order by u.created_at
  `;
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    role: r.role,
    isActive: r.is_active,
    forceReset: r.force_password_reset,
    twoFactor: r.two_factor,
    createdAt: new Date(r.created_at).toISOString(),
    lastLogin: r.last_login ? new Date(r.last_login).toISOString() : null,
  }));
}

export type AuditItem = {
  id: string;
  createdAt: string;
  actor: string | null;
  action: string;
  status: string;
  target: string | null;
  ip: string | null;
  details: Record<string, unknown>;
};

export async function listAudit(limit = 100): Promise<AuditItem[]> {
  const rows = await sql`
    select a.id, a.created_at, actor.email as actor, a.action, a.status, a.ip, a.details,
           coalesce(target.email, a.target_id) as target
    from staff_audit_log a
    left join staff_users actor on actor.id = a.actor_id
    left join staff_users target on a.target_type = 'staff_user' and target.id::text = a.target_id
    order by a.id desc
    limit ${limit}
  `;
  return rows.map((r) => ({
    id: String(r.id),
    createdAt: new Date(r.created_at).toISOString(),
    actor: r.actor,
    action: r.action,
    status: r.status,
    target: r.target,
    ip: r.ip,
    details: r.details ?? {},
  }));
}

// Like the links in emails these start from APP_URL. The address in the request can be an internal
// one, "localhost" for example, that opens nothing on the other person's computer.
export function linkFor(req: Request, path: string, token: string) {
  const url = new URL(path, appUrl(req) ?? req.url);
  url.searchParams.set("token", token);
  return url.toString();
}
