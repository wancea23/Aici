import { z } from "zod";
import sql from "@/server/db/owner";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { fail, json } from "@/server/http/responses";
import { openLogin } from "@/server/security/login-limit";
import { burnPasswordCheck, hashPassword, needsRehash, verifyPassword } from "@/server/security/password";
import { auditCitizen, findCitizenByEmail, findPendingSignup, rehashCitizenPassword } from "@/features/citizens/accounts";
import { openCitizenSession } from "@/features/citizens/session";
import { openLoginChallenge } from "@/features/two-factor/challenge";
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

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Completează emailul și parola.");
  const { email, password, altcha } = parsed.data;

  const attempt = await openLogin("citizen", req, emailIndex(email), altcha);
  if (attempt.refused) return attempt.refused;

  // Exactly one hash in every case: the account's (when it has a password), the one of a sign up
  // still waiting for its link, or a dummy. OAuth-only accounts (password_hash = null) fall into
  // the dummy check too, so timing and the error message never reveal how the account was created.
  const [user, signup] = await Promise.all([findCitizenByEmail(email), findPendingSignup(email)]);
  const stored = user ? user.password_hash : signup?.password_hash;
  const ok = stored ? await verifyPassword(stored, password) : await burnPasswordCheck(password);

  // Only said once the password is right, so it tells a stranger nothing.
  if (ok && !user) {
    await attempt.giveBack();
    return fail(403, "Nu ai confirmat încă emailul. Deschide linkul primit sau înregistrează-te din nou ca să primești altul.");
  }

  const refuse = async (reason: string) => {
    await auditCitizen("citizen.login", "failure", user?.id, { reason });
    return fail(401, "Email sau parolă greșită.", { challenge: attempt.challengeNext });
  };
  if (!ok || !user) return refuse(!user ? "unknown_email" : !user.password_hash ? "oauth_only" : "wrong_password");

  // Slow like the check above, so it comes before the transaction.
  const freshHash = user.password_hash && needsRehash(user.password_hash) ? await hashPassword(password) : null;

  // Checking a password takes a moment, and in that moment it can be reset or two-step sign in
  // turned on. So the account is looked at again and stays locked until the session is saved.
  // A change that was first makes this a wrong password, and one that comes after has to wait,
  // sees the new session and ends it too.
  const opened = await sql.begin(async (tx) => {
    const [account] = await tx<{ two_factor: boolean }[]>`
      select totp_enabled_at is not null as two_factor from citizen_users
      where id = ${user.id} and password_hash = ${user.password_hash}
      for no key update
    `;
    if (!account) return null;
    if (freshHash) await rehashCitizenPassword(user.id, freshHash, tx);
    const giveCookie = await (account.two_factor
      ? openLoginChallenge("citizen", user.id, tx)
      : openCitizenSession(user.id, tx));
    return { ...account, giveCookie };
  });
  if (!opened) return refuse("changed_meanwhile");
  await attempt.passed();
  await opened.giveCookie();

  // With two-step sign in on, the right password only opens the second step: the form asks
  // for the code from the app, which goes to /api/citizen/login/code.
  if (opened.two_factor) {
    await auditCitizen("citizen.login_password", "success", user.id);
    return json({ twoFactor: true });
  }

  await auditCitizen("citizen.login", "success", user.id);
  return json({ next: safeNext(parsed.data.next, "/") });
}

export const POST = safeRoute(handlePost);
