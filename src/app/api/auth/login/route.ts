import { z } from "zod";
import sql from "@/server/db/owner";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { clientInfo } from "@/server/http/request";
import { fail, json } from "@/server/http/responses";
import { openLogin } from "@/server/security/login-limit";
import { burnPasswordCheck, hashPassword, needsRehash, verifyPassword } from "@/server/security/password";
import { findStaffByEmail } from "@/features/staff/accounts";
import { openSession } from "@/features/staff/session";
import { openLoginChallenge } from "@/features/two-factor/challenge";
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

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Completează emailul și parola.");
  const { email, password, altcha } = parsed.data;

  const client = clientInfo(req);
  // The same counters apply whether or not the email exists, so they reveal nothing.
  const attempt = await openLogin("staff", req, sha256(email.toLowerCase()), altcha);
  if (attempt.refused) return attempt.refused;

  const user = await findStaffByEmail(email);
  const ok =
    user && user.is_active
      ? await verifyPassword(user.password_hash, password)
      : await burnPasswordCheck(password);

  const refuse = async (reason: string) => {
    await audit({
      action: "auth.login",
      status: "failure",
      targetType: user ? "staff_user" : undefined,
      targetId: user?.id,
      client,
      details: { reason },
    });
    return fail(401, "Email sau parolă greșită.", { challenge: attempt.challengeNext });
  };
  if (!user || !ok) return refuse(!user ? "unknown_email" : user.is_active ? "wrong_password" : "inactive");

  // Slow like the check above, so it comes before the transaction.
  const freshHash = needsRehash(user.password_hash) ? await hashPassword(password) : null;

  // Checking a password takes a moment, and in that moment it can be reset, the account turned off
  // or two-step sign in turned on. So the account is looked at again and stays locked until the
  // session is saved. A change that was first makes this a wrong password, and one that comes
  // after has to wait, sees the new session and ends it too.
  const opened = await sql.begin(async (tx) => {
    const [account] = await tx<{ two_factor: boolean; force_password_reset: boolean }[]>`
      select totp_enabled_at is not null as two_factor, force_password_reset from staff_users
      where id = ${user.id} and password_hash = ${user.password_hash} and is_active
      for no key update
    `;
    if (!account) return null;
    if (freshHash) {
      await tx`update staff_users set password_hash = ${freshHash}, updated_at = now() where id = ${user.id}`;
    }
    const giveCookie = await (account.two_factor
      ? openLoginChallenge("staff", user.id, tx)
      : openSession(user.id, client, tx));
    return { ...account, giveCookie };
  });
  if (!opened) return refuse("changed_meanwhile");
  await attempt.passed();
  await opened.giveCookie();

  // With two-step sign in on, the right password only opens the second step: the form asks
  // for the code from the app, which goes to /api/auth/login/code.
  if (opened.two_factor) {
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

  await audit({
    actorId: user.id,
    action: "auth.login",
    status: "success",
    targetType: "staff_user",
    targetId: user.id,
    client,
  });

  return json({ next: opened.force_password_reset ? "/account/password" : safeNext(parsed.data.next) });
}

export const POST = safeRoute(handlePost);
