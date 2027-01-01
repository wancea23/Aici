import { after } from "next/server";
import { z } from "zod";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { limitKey } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { hit, peek, rules } from "@/server/security/rate-limit";
import { verifyAltcha } from "@/server/security/altcha";
import { hashPassword, validateNewPassword } from "@/server/security/password";
import { auditCitizen, createSignup, findCitizenByEmail } from "@/features/citizens/accounts";
import { emailIndex } from "@/server/security/crypto";
import { appUrl, canSendMail, existingAccountMail, sendMail, signupMail } from "@/server/mail";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({
  email: z.string().trim().toLowerCase().max(254).email(),
  password: z.string().min(1).max(1024),
  altcha: z.string().max(4096).optional(),
});

async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Scrie o adresă de email validă și o parolă.");
  const { email, password, altcha } = parsed.data;

  const base = appUrl(req);
  if (!base || !canSendMail()) {
    console.error("sign up needs APP_URL and SMTP_HOST in production");
    return fail(503, "Înregistrarea nu merge acum. Încearcă mai târziu.");
  }

  const ipKey = limitKey(req);
  const emailKey = emailIndex(email);
  const [byIp, byEmail] = await Promise.all([
    peek(rules.registerIp, ipKey),
    peek(rules.registerEmail, emailKey),
  ]);
  if (byIp.blocked || byEmail.blocked) return tooMany(Math.max(byIp.retryAfter, byEmail.retryAfter));

  // Always asked for here: every sign up sends an email, and bots shouldn't get to send them.
  if (!(await verifyAltcha(altcha))) {
    return fail(400, "Bifează verificarea de mai jos și încearcă din nou.", { challenge: true });
  }

  const problem = await validateNewPassword(password, email, "citizen");
  if (problem) return fail(400, problem);

  // Counted and checked again in one step, so requests sent together can't all send an email.
  const [ipHit, emailHit] = await Promise.all([hit(rules.registerIp, ipKey), hit(rules.registerEmail, emailKey)]);
  if (ipHit.blocked || emailHit.blocked) return tooMany(Math.max(ipHit.retryAfter, emailHit.retryAfter));

  // Everything that depends on whether the address already has an account runs after the
  // answer is sent, so neither the answer nor its timing gives that away. The owner of the
  // address learns which case it was from the email.
  after(async () => {
    try {
      const existing = await findCitizenByEmail(email);
      if (existing) {
        await sendMail(existingAccountMail(email, base));
      } else {
        const token = await createSignup(email, await hashPassword(password));
        await sendMail(signupMail(email, `${base}/verify-email?token=${token}`));
      }
      await auditCitizen("citizen.signup", "success", existing?.id, { existing: Boolean(existing) });
    } catch (err) {
      console.error("sign up failed after the answer was sent", err);
    }
  });

  return json({ sent: true });
}

export const POST = safeRoute(handlePost);
