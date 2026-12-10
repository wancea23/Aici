import { after } from "next/server";
import { z } from "zod";
import { oauthErrorMessage } from "@/features/oauth/decision";
import { providerLabels } from "@/features/oauth/providers";
import { clearPendingLink, completePendingLink, currentPendingLink } from "@/features/oauth/store";
import { auditCitizen } from "@/features/citizens/accounts";
import { startCitizenSession } from "@/features/citizens/session";
import { checkSecondFactor } from "@/features/two-factor/store";
import { appUrl, canSendMail, oauthLinkMail, sendMail } from "@/server/mail";
import { safeNext } from "@/server/http/redirect";
import { clientInfo } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { sameOrigin } from "@/server/security/csrf";
import { verifyPassword } from "@/server/security/password";
import { clearLimit, peek, recordFailure, rules } from "@/server/security/rate-limit";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({
  password: z.string().min(1).max(1024),
  code: z.string().trim().min(1).max(32).optional(),
});

// Confirms ownership of an existing email+password citizen account before binding a new
// Google, Facebook, or GitHub identity to it. Blocks OAuth pre-hijacking completely.
async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const pending = await currentPendingLink();
  if (!pending || !pending.passwordHash) {
    await clearPendingLink();
    return fail(401, "Cererea de conectare a expirat. Începe din nou.", { restart: true });
  }

  const parsed = input.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Scrie parola contului tău Aici.");
  const { password, code } = parsed.data;

  const ipKey = clientInfo(req).ip ?? "unknown";
  const [byUser, byIp] = await Promise.all([
    peek(rules.oauthLink, pending.userId),
    peek(rules.citizenLoginIp, ipKey),
  ]);
  if (byUser.blocked || byIp.blocked) {
    return tooMany(Math.max(byUser.retryAfter, byIp.retryAfter));
  }

  const passwordOk = await verifyPassword(pending.passwordHash, password);
  if (!passwordOk) {
    await Promise.all([
      recordFailure(rules.oauthLink, pending.userId),
      recordFailure(rules.citizenLoginIp, ipKey),
    ]);
    await auditCitizen("citizen.oauth_link", "failure", pending.userId, {
      provider: pending.provider,
      reason: "wrong_password",
    });
    return fail(401, "Parola nu este corectă.");
  }

  // Only reveal that the account has 2FA after the password has already been verified.
  if (pending.twoFactor) {
    if (!code) {
      return json({ needCode: true });
    }
    const tfKey = `citizen:${pending.userId}`;
    const tfLimit = await peek(rules.twoFactorLogin, tfKey);
    if (tfLimit.blocked) return tooMany(tfLimit.retryAfter);

    const used = await checkSecondFactor("citizen", pending.userId, code);
    if (!used) {
      await recordFailure(rules.twoFactorLogin, tfKey);
      await auditCitizen("citizen.oauth_link", "failure", pending.userId, {
        provider: pending.provider,
        reason: "wrong_2fa_code",
      });
      return fail(401, "Cod greșit sau deja folosit. Așteaptă codul următor din aplicație.", { needCode: true });
    }
    await clearLimit(rules.twoFactorLogin, tfKey);
  }

  await clearLimit(rules.oauthLink, pending.userId);

  const outcome = await completePendingLink(pending.id);
  if (outcome === "expired") {
    return fail(401, "Cererea de conectare a expirat. Începe din nou.", { restart: true });
  }
  if (outcome === "linked_to_other" || outcome === "provider_already_bound") {
    await auditCitizen("citizen.oauth_link", "failure", pending.userId, {
      provider: pending.provider,
      reason: outcome,
    });
    return fail(409, oauthErrorMessage(outcome, pending.provider) ?? "Contul nu poate fi conectat.");
  }

  await startCitizenSession(pending.userId);
  await auditCitizen("citizen.oauth_link", "success", pending.userId, {
    provider: pending.provider,
    mode: "password_confirm",
  });

  const base = appUrl(req);
  if (base && canSendMail()) {
    after(async () => {
      try {
        await sendMail(oauthLinkMail(pending.accountEmail, providerLabels[pending.provider], true, base));
      } catch (err) {
        console.error("oauth link email failed", err);
      }
    });
  }

  return json({ next: safeNext(pending.nextPath, "/") });
}

async function handleDelete(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");
  await clearPendingLink();
  return json({ cancelled: true });
}

export const POST = safeRoute(handlePost);
export const DELETE = safeRoute(handleDelete);
