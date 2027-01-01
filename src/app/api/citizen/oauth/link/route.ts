import { after } from "next/server";
import { z } from "zod";
import { oauthErrorMessage } from "@/features/oauth/decision";
import { codeStepPath } from "@/features/oauth/page-route";
import { providerLabels } from "@/features/oauth/providers";
import { clearPendingLink, completePendingLink, currentPendingLink, startSocialSession } from "@/features/oauth/store";
import { auditCitizen } from "@/features/citizens/accounts";
import { checkSecondFactor } from "@/features/two-factor/store";
import { appUrl, canSendMail, oauthLinkMail, sendMail } from "@/server/mail";
import { readJson } from "@/server/http/read-json";
import { safeNext } from "@/server/http/redirect";
import { limitKey } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { sameOrigin } from "@/server/security/csrf";
import { verifyPassword } from "@/server/security/password";
import { clearLimit, release, reserve, rules } from "@/server/security/rate-limit";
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

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Scrie parola contului tău Aici.");
  const { password, code } = parsed.data;

  const ipKey = limitKey(req);
  const byUser = await reserve(rules.oauthLink, pending.userId);
  if (byUser.blocked) return tooMany(byUser.retryAfter);
  const byIp = await reserve(rules.citizenLoginIp, ipKey);
  if (byIp.blocked) {
    await release(rules.oauthLink, pending.userId);
    return tooMany(byIp.retryAfter);
  }

  const passwordOk = await verifyPassword(pending.passwordHash, password);
  if (!passwordOk) {
    await auditCitizen("citizen.oauth_link", "failure", pending.userId, {
      provider: pending.provider,
      reason: "wrong_password",
    });
    return fail(401, "Parola nu este corectă.");
  }

  await Promise.all([release(rules.oauthLink, pending.userId), release(rules.citizenLoginIp, ipKey)]);

  // Only reveal that the account has 2FA after the password has already been verified.
  if (pending.twoFactor) {
    if (!code) {
      return json({ needCode: true });
    }
    const tfKey = `citizen:${pending.userId}`;
    const tfLimit = await reserve(rules.twoFactorLogin, tfKey);
    if (tfLimit.blocked) return tooMany(tfLimit.retryAfter);

    const used = await checkSecondFactor("citizen", pending.userId, code);
    if (!used) {
      await auditCitizen("citizen.oauth_link", "failure", pending.userId, {
        provider: pending.provider,
        reason: "wrong_2fa_code",
      });
      return fail(401, "Cod greșit sau deja folosit. Așteaptă codul următor din aplicație.", { needCode: true });
    }
    await clearLimit(rules.twoFactorLogin, tfKey);
  }

  await clearLimit(rules.oauthLink, pending.userId);

  const outcome = await completePendingLink(pending.id, pending.userId);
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

  // twoFactor: the code was just checked. Turned on after that, the person still has to give one.
  const opened = await startSocialSession(pending.userId, pending.provider, pending.providerUserHash, pending.twoFactor);
  if (!opened) {
    return fail(401, "Cererea de conectare a expirat. Începe din nou.", { restart: true });
  }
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

  const next = safeNext(pending.nextPath, "/");
  return json({ next: opened === "code" ? codeStepPath(next) : next });
}

async function handleDelete(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");
  await clearPendingLink();
  return json({ cancelled: true });
}

export const POST = safeRoute(handlePost);
export const DELETE = safeRoute(handleDelete);
