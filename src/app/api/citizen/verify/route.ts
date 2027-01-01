import { z } from "zod";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { limitKey } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { peek, recordFailure, rules } from "@/server/security/rate-limit";
import { auditCitizen, completeSignup, findSignup } from "@/features/citizens/accounts";
import { startCitizenSession } from "@/features/citizens/session";
import { verifyPassword } from "@/server/security/password";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({ token: z.string().max(128), password: z.string().min(1).max(1024) });

const EXPIRED = "Linkul nu mai este valabil sau a fost deja folosit.";

// The link proves who reads the mailbox, the password proves it is the person who signed up.
// With the link alone, someone could sign up with another person's address, wait for them to
// open the email, and own an account in their name with a password only the stranger knows.
async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Scrie parola aleasă la înregistrare.");
  const ipKey = limitKey(req);

  const limit = await peek(rules.tokenIp, ipKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  const signup = await findSignup(parsed.data.token);
  if (!signup) {
    await recordFailure(rules.tokenIp, ipKey);
    return fail(400, EXPIRED);
  }

  if (!(await verifyPassword(signup.password_hash, parsed.data.password))) {
    await recordFailure(rules.tokenIp, ipKey);
    return fail(401, "Nu este parola aleasă la înregistrare.", { wrongPassword: true });
  }

  const result = await completeSignup(signup);
  if (result === "used") return fail(400, EXPIRED);
  if (result === "exists") return fail(409, "Adresa aceasta are deja un cont confirmat.");

  await auditCitizen("citizen.email_verified", "success", result.id);
  await startCitizenSession(result.id);
  return json({ verified: true });
}

export const POST = safeRoute(handlePost);
