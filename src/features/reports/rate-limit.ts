import type { LimitState, Rule } from "@/server/security/rate-limit";

// Single source of truth for report submission limits:
// - One shared IP (school, office, mobile NAT) can send up to 300 reports per hour total.
// - A signed-in citizen has their own 20/hour account budget, unaffected by anonymous traffic on
//   the same Wi-Fi.
// - Anonymous reports on one IP get 10/hour without friction; after that each needs an ALTCHA
//   proof-of-work check up to the 300/hour IP ceiling.
export const reportRateRules = {
  ip: { name: "report-ip", windowSec: 60 * 60, max: 300 },
  account: { name: "report-account", windowSec: 60 * 60, max: 20 },
  anonIp: { name: "report-anon-ip", windowSec: 60 * 60, max: 300, challengeAfter: 10 },
  // A saved report that arrives again because its answer got lost. Counted apart from report-ip: it
  // needs no ALTCHA, so one report sent over and over would use up the limit of the whole network.
  repeatIp: { name: "report-repeat-ip", windowSec: 60 * 60, max: 300 },
  // Raised alongside report-ip so duplicate checks keep working on shared Wi-Fi.
  nearbyIp: { name: "nearby-ip", windowSec: 60 * 60, max: 600 },
} satisfies Record<string, Rule>;

export type ReportRateRules = {
  ip: Rule;
  account: Rule;
  anonIp: Rule;
};

export type ReportRateDeps = {
  peek: (rule: Rule, id: string) => Promise<LimitState>;
  hit: (rule: Rule, id: string) => Promise<LimitState>;
  hitFree: (rule: Rule, id: string) => Promise<LimitState>;
  verifyAltcha: (payload: unknown) => Promise<boolean>;
};

export type ReportGateResult =
  | { ok: true }
  | { ok: false; kind: "blocked"; scope: "ip" | "account"; retryAfter: number }
  | { ok: false; kind: "challenge"; reason: "required" | "invalid" };

// Signed-in citizens never get an ALTCHA puzzle from anonymous traffic on their Wi-Fi.
// We peek the shared IP cap first so a full IP does not burn the citizen's personal budget,
// then hit the account limit first so an account at 20/hour does not burn the shared IP budget.
export async function checkSignedInReportLimit(
  ipKey: string,
  citizenId: string,
  deps: Pick<ReportRateDeps, "peek" | "hit">,
  rules: Pick<ReportRateRules, "ip" | "account"> = reportRateRules
): Promise<Exclude<ReportGateResult, { kind: "challenge" }>> {
  const ipState = await deps.peek(rules.ip, ipKey);
  if (ipState.blocked) {
    return { ok: false, kind: "blocked", scope: "ip", retryAfter: ipState.retryAfter };
  }

  const accountLimit = await deps.hit(rules.account, citizenId);
  if (accountLimit.blocked) {
    return { ok: false, kind: "blocked", scope: "account", retryAfter: accountLimit.retryAfter };
  }

  const ipLimit = await deps.hit(rules.ip, ipKey);
  if (ipLimit.blocked) {
    return { ok: false, kind: "blocked", scope: "ip", retryAfter: ipLimit.retryAfter };
  }

  return { ok: true };
}

// Anonymous reports get challengeAfter free submissions per IP, then each submission requires a
// valid ALTCHA payload. Missing or invalid challenges never touch the shared report-ip counter,
// so a bot flooding unchallenged requests cannot lock out signed-in users on the same network.
export async function checkAnonymousReportLimit(
  ipKey: string,
  altcha: string | undefined,
  deps: ReportRateDeps,
  rules: ReportRateRules = reportRateRules
): Promise<ReportGateResult> {
  const ipState = await deps.peek(rules.ip, ipKey);
  if (ipState.blocked) {
    return { ok: false, kind: "blocked", scope: "ip", retryAfter: ipState.retryAfter };
  }

  if (altcha) {
    const valid = await deps.verifyAltcha(altcha);
    if (!valid) {
      return { ok: false, kind: "challenge", reason: "invalid" };
    }
  } else {
    const free = await deps.hitFree(rules.anonIp, ipKey);
    if (free.needsChallenge) {
      return { ok: false, kind: "challenge", reason: "required" };
    }
  }

  const ipLimit = await deps.hit(rules.ip, ipKey);
  if (ipLimit.blocked) {
    return { ok: false, kind: "blocked", scope: "ip", retryAfter: ipLimit.retryAfter };
  }

  return { ok: true };
}

export function reportBlockedMessage(scope: "ip" | "account", wait: string): string {
  if (scope === "account") {
    return `Ai atins limita de ${reportRateRules.account.max} de sesizări pe oră pentru contul tău. Mai încearcă peste ${wait}.`;
  }
  return `S-a atins limita de sesizări pe oră pentru această rețea. Mai încearcă peste ${wait}.`;
}

export function reportChallengeMessage(reason: "required" | "invalid"): string {
  if (reason === "invalid") {
    return "Verificarea a expirat sau nu e validă. Bifează din nou și încearcă iar.";
  }
  return "S-au trimis mai multe sesizări de pe această rețea. Bifează verificarea de mai sus și trimite din nou.";
}
