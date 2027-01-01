import { z } from "zod";
import { auditCitizen, findCitizenById } from "@/features/citizens/accounts";
import { CONFIRM_WORD, confirmMatches } from "@/features/citizens/confirm-word";
import { deleteCitizenAccount } from "@/features/citizens/personal-data";
import { currentCitizen, endCitizenSession, signedInRecently } from "@/features/citizens/session";
import { readJson } from "@/server/http/read-json";
import { fail, json, tooMany } from "@/server/http/responses";
import { sameOrigin } from "@/server/security/csrf";
import { verifyPassword } from "@/server/security/password";
import { safeEqual } from "@/server/security/tokens";
import { reserve, rules } from "@/server/security/rate-limit";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({
  password: z.string().max(1024).optional(),
  email: z.string().trim().max(254).optional(),
  confirm: z.string().max(64),
});

// Deleting is permanent, so it asks for re-confirmation even though the session is already
// valid: the password for password accounts, or the account's email and a fresh sign in for
// OAuth-only accounts.
async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const citizen = await currentCitizen();
  if (!citizen) return fail(401, "Autentifică-te din nou.");

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Completează confirmarea pentru ștergerea contului.");
  if (!confirmMatches(parsed.data.confirm)) return fail(400, `Scrie ${CONFIRM_WORD} ca să confirmi.`);

  const limit = await reserve(rules.citizenDelete, citizen.id);
  if (limit.blocked) return tooMany(limit.retryAfter);

  const account = await findCitizenById(citizen.id);
  if (!account) return fail(401, "Autentifică-te din nou.");

  if (account.password_hash) {
    if (!parsed.data.password || !(await verifyPassword(account.password_hash, parsed.data.password))) {
      await auditCitizen("citizen.account_delete", "failure", citizen.id, { reason: "wrong_password" });
      return fail(401, "Parola nu este corectă.");
    }
  } else {
    const typed = parsed.data.email?.trim().toLowerCase() ?? "";
    if (!typed || !safeEqual(typed, citizen.email.trim().toLowerCase())) {
      await auditCitizen("citizen.account_delete", "failure", citizen.id, { reason: "wrong_email" });
      return fail(401, "Adresa de email nu se potrivește cu cea a contului.");
    }
    // The email is printed on the profile page, so alone it proves nothing about who is typing.
    if (!(await signedInRecently())) {
      return fail(401, "Din motive de siguranță, ieși din cont, conectează-te din nou și reia în cel mult 10 minute.");
    }
  }

  await deleteCitizenAccount(citizen.id, citizen.email);
  // The account is gone from the log's point of view too, only the id stays.
  await auditCitizen("citizen.account_delete", "success", citizen.id);
  await endCitizenSession();

  return json({ done: true });
}

export const POST = safeRoute(handlePost);
