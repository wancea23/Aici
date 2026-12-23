import "server-only";
import { limitKey } from "@/server/http/request";
import { fail, tooMany } from "@/server/http/responses";
import { verifyAltcha } from "@/server/security/altcha";
import { challengeDue, clearLimit, release, reserve, rules, type Claim, type Rule } from "@/server/security/rate-limit";

const limits = {
  staff: { pair: rules.loginPair, ip: rules.loginIp, account: rules.loginAccount },
  citizen: { pair: rules.citizenLoginPair, ip: rules.citizenLoginIp, account: rules.citizenLoginAccount },
};

// The three counters of a login, shared by the staff and the citizen route. The attempt is
// counted before the password is checked, so requests sent together can't slip past the limit.
// The growing wait belongs to one address trying one account: a stranger's wrong guesses slow
// down the stranger, not the owner of the account.
export async function openLogin(kind: "staff" | "citizen", req: Request, accountKey: string, altcha?: string) {
  const { pair, ip, account } = limits[kind];
  const ipKey = limitKey(req);
  const steps: [Rule, string][] = [
    [pair, `${ipKey}:${accountKey}`],
    [ip, ipKey],
    [account, accountKey],
  ];

  const claims: Claim[] = [];
  const giveBack = () => Promise.all(claims.map((_, i) => release(...steps[i])));

  // One after the other: a request refused by the first counter must not fill the next one.
  for (const [rule, id] of steps) {
    const claim = await reserve(rule, id);
    if (claim.blocked) {
      await giveBack();
      return { refused: tooMany(claim.retryAfter) };
    }
    claims.push(claim);
  }

  if (claims.some((claim) => claim.needsChallenge) && !(await verifyAltcha(altcha))) {
    await giveBack();
    return { refused: fail(400, "Bifează verificarea de mai jos și încearcă din nou.", { challenge: true }) };
  }

  return {
    refused: null,
    // the right password, but no sign in yet (email not confirmed)
    giveBack,
    // the right password: the account starts from zero, the address gets this attempt back
    passed: () => Promise.all([clearLimit(...steps[0]), release(...steps[1]), clearLimit(...steps[2])]),
    // whether the form should show the ALTCHA for the next try
    challengeNext: steps.some(([rule], i) => challengeDue(rule, claims[i].attempts)),
  };
}
