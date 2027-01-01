import "server-only";
import sql, { type Db } from "@/server/db/owner";
import { reportRateRules } from "@/features/reports/rate-limit";

export type Rule = {
  name: string;
  windowSec: number;
  max: number;
  // after this many failures each new one doubles the wait, up to 15 minutes
  backoffAfter?: number;
  // after this many failures the login form asks for an ALTCHA
  challengeAfter?: number;
};

// Slowing down instead of locking out, so nobody can lock a colleague out on purpose.
export const rules = {
  loginIp: { name: "login-ip", windowSec: 15 * 60, max: 50, challengeAfter: 20 },
  // No waiting here, only the ALTCHA and the ceiling: anyone can fill this counter for anyone.
  loginAccount: { name: "login-account", windowSec: 60 * 60, max: 100, challengeAfter: 10 },
  // one address guessing at one account, see login-limit.ts
  loginPair: { name: "login-pair", windowSec: 60 * 60, max: 50, backoffAfter: 5 },
  password: { name: "password", windowSec: 15 * 60, max: 20, backoffAfter: 3 },
  tokenIp: { name: "token-ip", windowSec: 15 * 60, max: 30 },
  reportIp: reportRateRules.ip,
  reportAccount: reportRateRules.account,
  reportAnonIp: reportRateRules.anonIp,
  // the duplicate check is public, so it gets a ceiling proportional to reportIp
  nearbyIp: reportRateRules.nearbyIp,
  registerIp: { name: "register-ip", windowSec: 60 * 60, max: 20 },
  // so the sign up form can't be used to flood someone's inbox
  registerEmail: { name: "register-email", windowSec: 60 * 60, max: 5 },
  // the forgotten password form sends emails too
  resetIp: { name: "reset-ip", windowSec: 60 * 60, max: 20 },
  resetEmail: { name: "reset-email", windowSec: 60 * 60, max: 3 },
  // a status clicked back and forth shouldn't turn into a pile of emails
  statusMail: { name: "status-mail", windowSec: 60 * 60, max: 10 },
  citizenLoginIp: { name: "citizen-login-ip", windowSec: 15 * 60, max: 50, challengeAfter: 20 },
  citizenLoginAccount: { name: "citizen-login-account", windowSec: 60 * 60, max: 100, challengeAfter: 10 },
  citizenLoginPair: { name: "citizen-login-pair", windowSec: 60 * 60, max: 50, backoffAfter: 5 },
  // one download decrypts every report of the account, so it gets a low ceiling
  citizenExport: { name: "citizen-export", windowSec: 60 * 60, max: 5 },
  // the delete form asks for the password, so wrong tries slow down like a login
  citizenDelete: { name: "citizen-delete", windowSec: 15 * 60, max: 10, backoffAfter: 3 },
  // Wrong codes at the second sign in step, per account. A right password doesn't clear it, only
  // a right code, so someone who knows the password can't reset it by signing in again.
  twoFactorLogin: { name: "2fa-login", windowSec: 60 * 60, max: 10, backoffAfter: 3 },
  // Turning two-step sign in on or off asks for the password and a code, wrong tries slow down.
  twoFactorManage: { name: "2fa-manage", windowSec: 15 * 60, max: 10, backoffAfter: 3 },
  // Starting an OAuth redirect creates a state row, so cap floods per IP.
  oauthStartIp: { name: "oauth-start-ip", windowSec: 15 * 60, max: 60 },
  // Confirming an existing password to link a social account slows down wrong guesses.
  oauthLink: { name: "oauth-link", windowSec: 15 * 60, max: 10, backoffAfter: 3 },
  // A solved ALTCHA works once. It expires after 10 minutes, so remembering it for 15 is enough.
  altchaUsed: { name: "altcha-used", windowSec: 15 * 60, max: 1 },
} satisfies Record<string, Rule>;

export type LimitState = { blocked: boolean; retryAfter: number; needsChallenge: boolean };
export type Claim = LimitState & { attempts: number };

const rateKey = (rule: Rule, id: string) => `${rule.name}:${id}`;

export async function peek(rule: Rule, id: string): Promise<LimitState> {
  const [row] = await sql<{ attempts: number; backoff: number; window_left: number }[]>`
    select
      case when first_attempt_at > now() - ${rule.windowSec}::int * interval '1 second'
           then attempts else 0 end as attempts,
      greatest(0, ceil(extract(epoch from (coalesce(next_allowed_at, now()) - now()))))::int as backoff,
      greatest(0, ceil(extract(epoch from
        (first_attempt_at + ${rule.windowSec}::int * interval '1 second' - now()))))::int as window_left
    from staff_rate_limits
    where rate_key = ${rateKey(rule, id)}
  `;
  if (!row) return { blocked: false, retryAfter: 0, needsChallenge: false };
  if (row.attempts >= rule.max) {
    return { blocked: true, retryAfter: Math.max(1, row.window_left), needsChallenge: false };
  }
  if (row.backoff > 0) return { blocked: true, retryAfter: row.backoff, needsChallenge: false };
  return {
    blocked: false,
    retryAfter: 0,
    needsChallenge: rule.challengeAfter !== undefined && row.attempts >= rule.challengeAfter,
  };
}

export async function recordFailure(rule: Rule, id: string) {
  const key = rateKey(rule, id);
  const [row] = await sql<{ attempts: number }[]>`
    insert into staff_rate_limits (rate_key, attempts, first_attempt_at, last_attempt_at)
    values (${key}, 1, now(), now())
    on conflict (rate_key) do update set
      attempts = case
        when staff_rate_limits.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second' then 1
        else staff_rate_limits.attempts + 1 end,
      first_attempt_at = case
        when staff_rate_limits.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second' then now()
        else staff_rate_limits.first_attempt_at end,
      last_attempt_at = now()
    returning attempts
  `;

  if (rule.backoffAfter !== undefined && row.attempts >= rule.backoffAfter) {
    const wait = Math.min(2 ** (row.attempts - rule.backoffAfter + 1), 900);
    await sql`
      update staff_rate_limits set next_allowed_at = now() + ${wait}::int * interval '1 second'
      where rate_key = ${key}
    `;
  }

  await maybeCleanUp();
  return row.attempts;
}

// Old rows are cleared now and then instead of by a scheduled job. At most 500 at a time, found
// through the last_attempt_at index, so the request that happens to do it never waits long.
async function maybeCleanUp() {
  if (Math.random() >= 0.02) return;
  await sql`
    delete from staff_rate_limits where rate_key in (
      select rate_key from staff_rate_limits
      where last_attempt_at < now() - interval '1 day'
        and (next_allowed_at is null or next_allowed_at < now())
      limit 500
    )
  `;
}

// For guesses (passwords and codes): counts the guess before it is checked and refuses it when
// the limit is reached or the wait isn't over, all in one statement. With peek() first and
// recordFailure() after, 50 guesses sent together were all checked before the first was counted.
// A right guess is taken back with release() or clearLimit().
export async function reserve(rule: Rule, id: string): Promise<Claim> {
  const expired = sql`l.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second'`;
  const backoff = rule.backoffAfter ?? null;
  const [row] = await sql<{ attempts: number }[]>`
    insert into staff_rate_limits as l (rate_key, attempts, first_attempt_at, last_attempt_at)
    values (${rateKey(rule, id)}, 1, now(), now())
    on conflict (rate_key) do update set
      attempts = case when ${expired} then 1 else l.attempts + 1 end,
      first_attempt_at = case when ${expired} then now() else l.first_attempt_at end,
      last_attempt_at = now(),
      next_allowed_at = case when not (${expired}) and l.attempts + 1 >= ${backoff}::int
        then now() + least(power(2, l.attempts + 2 - ${backoff}::int), 900) * interval '1 second' end
    where (${expired} or l.attempts < ${rule.max}) and coalesce(l.next_allowed_at, now()) <= now()
    returning attempts
  `;
  await maybeCleanUp();
  // No row: the guess was refused and not counted. peek() says how long is left.
  if (!row) {
    const { retryAfter } = await peek(rule, id);
    return { blocked: true, retryAfter: Math.max(1, retryAfter), needsChallenge: false, attempts: rule.max };
  }
  return {
    blocked: false,
    retryAfter: 0,
    needsChallenge: rule.challengeAfter !== undefined && row.attempts > rule.challengeAfter,
    attempts: row.attempts,
  };
}

// Takes back a guess counted by reserve() that turned out right, or was never checked.
export async function release(rule: Rule, id: string) {
  await sql`
    update staff_rate_limits set attempts = greatest(attempts - 1, 0), next_allowed_at = null
    where rate_key = ${rateKey(rule, id)}
  `;
}

// For limits that count every request, not only the failed ones.
export const countAttempt = recordFailure;

// Counts this request and says whether it is over the limit, in one statement. peek() and then
// countAttempt() take two trips, and two requests arriving together could both pass the peek
// before either was counted. For rules that count every request and have no backoff.
export async function hit(rule: Rule, id: string): Promise<LimitState> {
  const [row] = await sql<{ attempts: number; window_left: number }[]>`
    insert into staff_rate_limits (rate_key, attempts, first_attempt_at, last_attempt_at)
    values (${rateKey(rule, id)}, 1, now(), now())
    on conflict (rate_key) do update set
      attempts = case
        when staff_rate_limits.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second' then 1
        else staff_rate_limits.attempts + 1 end,
      first_attempt_at = case
        when staff_rate_limits.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second' then now()
        else staff_rate_limits.first_attempt_at end,
      last_attempt_at = now()
    returning attempts,
      greatest(1, ceil(extract(epoch from
        (first_attempt_at + ${rule.windowSec}::int * interval '1 second' - now()))))::int as window_left
  `;
  await maybeCleanUp();
  // The same ceiling as peek: requests 1 to max pass, the one after is refused.
  return { blocked: row.attempts > rule.max, retryAfter: row.window_left, needsChallenge: false };
}

// Claims one free slot up to rule.challengeAfter in a single atomic statement.
// Once the free slots are used, attempts stops climbing (capped at freeLimit + 1) so repeated
// unchallenged requests cannot inflate the counter, while concurrent bursts still let at most
// freeLimit requests pass without a challenge.
export async function hitFree(rule: Rule, id: string): Promise<LimitState> {
  const freeLimit = rule.challengeAfter ?? rule.max;
  const [row] = await sql<{ attempts: number; window_left: number }[]>`
    insert into staff_rate_limits (rate_key, attempts, first_attempt_at, last_attempt_at)
    values (${rateKey(rule, id)}, 1, now(), now())
    on conflict (rate_key) do update set
      attempts = case
        when staff_rate_limits.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second' then 1
        when staff_rate_limits.attempts <= ${freeLimit} then staff_rate_limits.attempts + 1
        else staff_rate_limits.attempts end,
      first_attempt_at = case
        when staff_rate_limits.first_attempt_at <= now() - ${rule.windowSec}::int * interval '1 second' then now()
        else staff_rate_limits.first_attempt_at end,
      last_attempt_at = now()
    returning attempts,
      greatest(1, ceil(extract(epoch from
        (first_attempt_at + ${rule.windowSec}::int * interval '1 second' - now()))))::int as window_left
  `;
  await maybeCleanUp();
  if (row.attempts > freeLimit) {
    return { blocked: false, retryAfter: row.window_left, needsChallenge: true };
  }
  return { blocked: false, retryAfter: 0, needsChallenge: false };
}

export function challengeDue(rule: Rule, attempts: number) {
  return rule.challengeAfter !== undefined && attempts >= rule.challengeAfter;
}

export async function clearLimit(rule: Rule, id: string, db: Db = sql) {
  await db`delete from staff_rate_limits where rate_key = ${rateKey(rule, id)}`;
}
