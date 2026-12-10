import { z } from "zod";
import { sameOrigin } from "@/server/security/csrf";
import { clientInfo } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { challengeDue, clearLimit, peek, recordFailure, rules } from "@/server/security/rate-limit";
import { verifyAltcha } from "@/server/security/altcha";
import { burnPasswordCheck, hashPassword, needsRehash, verifyPassword } from "@/server/security/password";
import { auditCitizen, findCitizenByEmail, findPendingSignup, rehashCitizenPassword } from "@/features/citizens/accounts";
import { startCitizenSession } from "@/features/citizens/session";
import { startLoginChallenge } from "@/features/two-factor/challenge";
import { safeNext } from "@/server/http/redirect";
import { emailIndex } from "@/server/security/crypto";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({
  email: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(1024),
  altcha: z.string().max(4096).optional(),
  next: z.string().max(512).optional(),
});

// Same rules as the staff login, with counters of its own.
async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const parsed = input.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Completează emailul și parola.");
  const { email, password, altcha } = parsed.data;

  const ipKey = clientInfo(req).ip ?? "unknown";
  const accountKey = emailIndex(email);

  const [byIp, byAccount] = await Promise.all([
    peek(rules.citizenLoginIp, ipKey),
    peek(rules.citizenLoginAccount, accountKey),
  ]);
  if (byIp.blocked || byAccount.blocked) {
    return tooMany(Math.max(byIp.retryAfter, byAccount.retryAfter));
  }
  if ((byIp.needsChallenge || byAccount.needsChallenge) && !(await verifyAltcha(altcha))) {
    return fail(400, "Bifează verificarea de mai jos și încearcă din nou.", { challenge: true });
  }

  // Exactly one hash in every case: the account's (when it has a password), the one of a sign up
  // still waiting for its link, or a dummy. OAuth-only accounts (password_hash = null) fall into
  // the dummy check too, so timing and the error message never reveal how the account was created.
  const [user, signup] = await Promise.all([findCitizenByEmail(email), findPendingSignup(email)]);
  const stored = user ? user.password_hash : signup?.password_hash;
  const ok = stored ? await verifyPassword(stored, password) : await burnPasswordCheck(password);

  // Only said once the password is right, so it tells a stranger nothing.
  if (ok && !user) {
    return fail(403, "Nu ai confirmat încă emailul. Deschide linkul primit sau înregistrează-te din nou ca să primești altul.");
  }

  if (!ok || !user) {
    const [ipCount, accountCount] = await Promise.all([
      recordFailure(rules.citizenLoginIp, ipKey),
      recordFailure(rules.citizenLoginAccount, accountKey),
    ]);
    await auditCitizen("citizen.login", "failure", user?.id, {
      reason: !user ? "unknown_email" : !user.password_hash ? "oauth_only" : "wrong_password",
    });
    return fail(401, "Email sau parolă greșită.", {
      challenge: challengeDue(rules.citizenLoginIp, ipCount) || challengeDue(rules.citizenLoginAccount, accountCount),
    });
  }

  await clearLimit(rules.citizenLoginAccount, accountKey);
  if (user.password_hash && needsRehash(user.password_hash)) {
    await rehashCitizenPassword(user.id, await hashPassword(password));
  }

  // With two-step sign in on, the right password only opens the second step: the form asks
  // for the code from the app, which goes to /api/citizen/login/code.
  if (user.two_factor) {
    await startLoginChallenge("citizen", user.id);
    await auditCitizen("citizen.login_password", "success", user.id);
    return json({ twoFactor: true });
  }

  await startCitizenSession(user.id);
  await auditCitizen("citizen.login", "success", user.id);
  return json({ next: safeNext(parsed.data.next, "/") });
}

export const POST = safeRoute(handlePost);
