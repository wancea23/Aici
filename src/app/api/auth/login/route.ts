import { z } from "zod";
import sql from "@/server/db/owner";
import { sameOrigin } from "@/server/security/csrf";
import { clientInfo } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { challengeDue, clearLimit, peek, recordFailure, rules } from "@/server/security/rate-limit";
import { verifyAltcha } from "@/server/security/altcha";
import { burnPasswordCheck, hashPassword, needsRehash, verifyPassword } from "@/server/security/password";
import { findStaffByEmail } from "@/features/staff/accounts";
import { startSession } from "@/features/staff/session";
import { startLoginChallenge } from "@/features/two-factor/challenge";
import { audit } from "@/server/security/audit";
import { sha256 } from "@/server/security/tokens";
import { safeNext } from "@/server/http/redirect";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({
  email: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(1024),
  altcha: z.string().max(4096).optional(),
  next: z.string().max(512).optional(),
});

async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const parsed = input.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Completează emailul și parola.");
  const { email, password, altcha } = parsed.data;

  const client = clientInfo(req);
  const ipKey = client.ip ?? "unknown";
  // The same counters apply whether or not the email exists, so they reveal nothing.
  const accountKey = sha256(email.toLowerCase());

  const [byIp, byAccount] = await Promise.all([
    peek(rules.loginIp, ipKey),
    peek(rules.loginAccount, accountKey),
  ]);
  if (byIp.blocked || byAccount.blocked) {
    return tooMany(Math.max(byIp.retryAfter, byAccount.retryAfter));
  }
  if ((byIp.needsChallenge || byAccount.needsChallenge) && !(await verifyAltcha(altcha))) {
    return fail(400, "Bifează verificarea de mai jos și încearcă din nou.", { challenge: true });
  }

  const user = await findStaffByEmail(email);
  const ok =
    user && user.is_active
      ? await verifyPassword(user.password_hash, password)
      : await burnPasswordCheck(password);

  if (!user || !ok) {
    const [ipCount, accountCount] = await Promise.all([
      recordFailure(rules.loginIp, ipKey),
      recordFailure(rules.loginAccount, accountKey),
    ]);
    await audit({
      action: "auth.login",
      status: "failure",
      targetType: user ? "staff_user" : undefined,
      targetId: user?.id,
      client,
      details: { reason: !user ? "unknown_email" : user.is_active ? "wrong_password" : "inactive" },
    });
    return fail(401, "Email sau parolă greșită.", {
      challenge: challengeDue(rules.loginIp, ipCount) || challengeDue(rules.loginAccount, accountCount),
    });
  }

  await clearLimit(rules.loginAccount, accountKey);
  if (needsRehash(user.password_hash)) {
    const fresh = await hashPassword(password);
    await sql`update staff_users set password_hash = ${fresh}, updated_at = now() where id = ${user.id}`;
  }

  // With two-step sign in on, the right password only opens the second step: the form asks
  // for the code from the app, which goes to /api/auth/login/code.
  if (user.two_factor) {
    await startLoginChallenge("staff", user.id);
    await audit({
      actorId: user.id,
      action: "auth.login_password",
      status: "success",
      targetType: "staff_user",
      targetId: user.id,
      client,
    });
    return json({ twoFactor: true });
  }

  await startSession(user.id, client);
  await audit({
    actorId: user.id,
    action: "auth.login",
    status: "success",
    targetType: "staff_user",
    targetId: user.id,
    client,
  });

  return json({ next: user.force_password_reset ? "/account/password" : safeNext(parsed.data.next) });
}

export const POST = safeRoute(handlePost);
