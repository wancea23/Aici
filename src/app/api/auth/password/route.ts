import { z } from "zod";
import sql from "@/server/db/owner";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { clientInfo } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { requireStaffApi } from "@/features/staff/dal";
import { clearLimit, recordFailure, release, reserve, rules } from "@/server/security/rate-limit";
import { hashPassword, normalizePassword, validateNewPassword, verifyPassword } from "@/server/security/password";
import { changePassword, findStaffById } from "@/features/staff/accounts";
import { replaceAllSessions } from "@/features/staff/session";
import { audit } from "@/server/security/audit";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

// Thrown to undo the whole transaction below: returning would save what it did so far, and an
// admin's reset link would be used up by a change that never happened.
const REFUSED = new Error("the account changed in the meantime");

const input = z.object({
  current: z.string().min(1).max(1024),
  password: z.string().min(1).max(1024),
});

async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const auth = await requireStaffApi({ allowPasswordReset: true });
  if (!auth.ok) return auth.response;

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Completează ambele parole.");
  const { current, password } = parsed.data;
  const client = clientInfo(req);
  const limitKey = `password:${auth.user.id}`;

  const limit = await reserve(rules.password, limitKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  const logFailure = () => audit({ actorId: auth.user.id, action: "auth.password.changed", status: "failure", client });
  const user = await findStaffById(auth.user.id);
  if (!user || !(await verifyPassword(user.password_hash, current))) {
    await logFailure();
    return fail(400, "Parola actuală e greșită.");
  }
  await release(rules.password, limitKey);
  if (normalizePassword(current) === normalizePassword(password)) {
    return fail(400, "Parola nouă trebuie să fie diferită de cea actuală.");
  }

  const problem = await validateNewPassword(password, user.email);
  if (problem) return fail(400, problem);

  // The slow hash comes first, so the transaction stays short. In it the new password, the other
  // devices signed out and the log line are saved together or not at all: with separate steps an
  // error in between answered "try again" although the password was already the new one.
  const hash = await hashPassword(password);
  const giveCookie = await sql
    .begin(async (tx) => {
      if (!(await changePassword(tx, user.id, user.password_hash, hash))) throw REFUSED;
      await clearLimit(rules.password, limitKey, tx);
      await audit({ actorId: user.id, action: "auth.password.changed", status: "success", client }, tx);
      const openedAgain = await replaceAllSessions(tx, user.id, client, auth.session);
      if (!openedAgain) throw REFUSED;
      return openedAgain;
    })
    .catch((err) => {
      if (err !== REFUSED) throw err;
      return null;
    });
  if (!giveCookie) {
    // a reset, another password change or a deactivation: each of them signs this device out too
    await recordFailure(rules.password, limitKey);
    await logFailure();
    return fail(401, "Sesiunea a expirat. Autentifică-te din nou.");
  }
  await giveCookie();

  return json({ next: "/dashboard" });
}

export const POST = safeRoute(handlePost);
