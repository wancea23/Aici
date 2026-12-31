import "server-only";
import { auditCitizen, findCitizenById } from "@/features/citizens/accounts";
import { signedInRecently } from "@/features/citizens/session";
import { checkSecondFactor } from "@/features/two-factor/store";
import { fail, json, tooMany } from "@/server/http/responses";
import { verifyPassword } from "@/server/security/password";
import { clearLimit, release, reserve, rules } from "@/server/security/rate-limit";

// Asked before a way to sign in is added to an account or taken away. A session alone is not enough:
// someone at a borrowed browser could connect their own Google and keep the account for good.
// Returns null when the owner is confirmed, otherwise the answer to send back.
export async function confirmOwner(
  citizenId: string,
  action: string,
  proof: { password?: string; code?: string }
): Promise<Response | null> {
  const account = await findCitizenById(citizenId);
  if (!account) return fail(401, "Autentifică-te din nou.");

  // No password to ask for (account made with Google, Facebook or GitHub): a fresh sign in counts.
  if (!account.password_hash) {
    if (await signedInRecently()) return null;
    return fail(401, "Din motive de siguranță, ieși din cont, conectează-te din nou și reia în cel mult 10 minute.");
  }

  const limit = await reserve(rules.oauthLink, citizenId);
  if (limit.blocked) return tooMany(limit.retryAfter);

  if (!proof.password || !(await verifyPassword(account.password_hash, proof.password))) {
    await auditCitizen(action, "failure", citizenId, { reason: "wrong_password" });
    return fail(401, "Parola nu este corectă.");
  }

  // right so far, the code still has its own counter
  await release(rules.oauthLink, citizenId);

  if (account.two_factor) {
    if (!proof.code) return json({ needCode: true });
    const codeKey = `citizen:${citizenId}`;
    const codeLimit = await reserve(rules.twoFactorLogin, codeKey);
    if (codeLimit.blocked) return tooMany(codeLimit.retryAfter);
    if (!(await checkSecondFactor("citizen", citizenId, proof.code))) {
      await auditCitizen(action, "failure", citizenId, { reason: "wrong_2fa_code" });
      return fail(401, "Cod greșit sau deja folosit. Așteaptă codul următor din aplicație.", { needCode: true });
    }
    await clearLimit(rules.twoFactorLogin, codeKey);
  }

  await clearLimit(rules.oauthLink, citizenId);
  return null;
}
