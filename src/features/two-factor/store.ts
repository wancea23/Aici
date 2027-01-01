import "server-only";
import sql, { type Db } from "@/server/db/owner";
import { decryptText, encryptText } from "@/server/security/crypto";
import { groupedKey, matchTotp, newTotpSecret, totpUri } from "@/server/security/totp";
import { hashRecoveryCode, looksLikeRecoveryCode, newRecoveryCodes } from "@/server/security/recovery-codes";

export type AccountKind = "citizen" | "staff";

// Both kinds of account keep two-step sign in in the same columns, only the table differs.
// The table name comes from this fixed list, never from the request.
const TABLE = { citizen: "citizen_users", staff: "staff_users" } as const;

// How the entry is named in the app, so a person with both accounts can tell them apart.
const ISSUER = { citizen: "Aici", staff: "Aici Primarie" } as const;

export type TwoFactorStatus = { enabled: boolean; since: string | null; codesLeft: number };

// The secret is encrypted like the citizen data, bound to its account: copied onto another
// row it no longer decrypts.
const context = (kind: AccountKind, userId: string) => `${kind}:${userId}:totp`;

function readSecret(kind: AccountKind, userId: string, stored: string) {
  return Buffer.from(decryptText(stored, context(kind, userId)), "hex");
}

export async function twoFactorStatus(kind: AccountKind, userId: string): Promise<TwoFactorStatus> {
  const [row] = await sql<{ totp_enabled_at: Date | null; codes_left: number }[]>`
    select totp_enabled_at, cardinality(recovery_codes) as codes_left
    from ${sql(TABLE[kind])} where id = ${userId}
  `;
  if (!row?.totp_enabled_at) return { enabled: false, since: null, codesLeft: 0 };
  return { enabled: true, since: new Date(row.totp_enabled_at).toISOString(), codesLeft: row.codes_left };
}

// Step 1 of turning it on: a new secret, saved but not used until the app proves it has it.
// Starting again replaces a setup that was never finished. Null if it is already on.
export async function startSetup(kind: AccountKind, userId: string, email: string) {
  const secret = newTotpSecret();
  const [row] = await sql`
    update ${sql(TABLE[kind])}
    set totp_secret = ${encryptText(secret.toString("hex"), context(kind, userId))}, updated_at = now()
    where id = ${userId} and totp_enabled_at is null
    returning id
  `;
  if (!row) return null;
  return { uri: totpUri(ISSUER[kind], email, secret), key: groupedKey(secret) };
}

// Step 2: the first code from the app. Only then is it on, with ten fresh backup codes,
// returned once in plain text. Null for a wrong code or when there is no setup to finish.
export async function confirmSetup(
  kind: AccountKind,
  userId: string,
  code: string,
  db: Db = sql
): Promise<string[] | null> {
  const [row] = await db<{ totp_secret: string }[]>`
    select totp_secret from ${sql(TABLE[kind])}
    where id = ${userId} and totp_enabled_at is null and totp_secret is not null
  `;
  if (!row) return null;

  const step = matchTotp(readSecret(kind, userId, row.totp_secret), code);
  if (step === null) return null;

  const codes = newRecoveryCodes();
  const [done] = await db`
    update ${sql(TABLE[kind])}
    set totp_enabled_at = now(), totp_last_step = ${step},
        recovery_codes = ${codes.map(hashRecoveryCode)}::text[], updated_at = now()
    where id = ${userId} and totp_enabled_at is null
    returning id
  `;
  return done ? codes : null;
}

// At sign in, and to turn it off: a 6 digit code from the app or one of the backup codes.
// An app code is taken only for a later step than the last one used, and a backup code is
// removed as it is used, both in the same statement that checks them, so neither works twice.
export async function checkSecondFactor(
  kind: AccountKind,
  userId: string,
  input: string,
  db: Db = sql
): Promise<"app" | "recovery" | null> {
  const code = input.replace(/\s/g, "");

  if (/^\d{6}$/.test(code)) {
    const [row] = await db<{ totp_secret: string }[]>`
      select totp_secret from ${sql(TABLE[kind])}
      where id = ${userId} and totp_enabled_at is not null
    `;
    if (!row) return null;
    const step = matchTotp(readSecret(kind, userId, row.totp_secret), code);
    if (step === null) return null;
    const [used] = await db`
      update ${sql(TABLE[kind])} set totp_last_step = ${step}
      where id = ${userId} and (totp_last_step is null or totp_last_step < ${step})
      returning id
    `;
    return used ? "app" : null;
  }

  if (!looksLikeRecoveryCode(code)) return null;
  const hash = hashRecoveryCode(code);
  const [used] = await db`
    update ${sql(TABLE[kind])}
    set recovery_codes = array_remove(recovery_codes, ${hash}), updated_at = now()
    where id = ${userId} and totp_enabled_at is not null and ${hash} = any(recovery_codes)
    returning id
  `;
  return used ? "recovery" : null;
}

export async function disableTwoFactor(kind: AccountKind, userId: string, db: Db = sql) {
  await db`
    update ${sql(TABLE[kind])}
    set totp_secret = null, totp_enabled_at = null, totp_last_step = null,
        recovery_codes = '{}', updated_at = now()
    where id = ${userId}
  `;
}
