import { after } from "next/server";
import { z } from "zod";
import { OAUTH_PROVIDERS, providerLabels } from "@/features/oauth/providers";
import { unlinkIdentity } from "@/features/oauth/store";
import { auditCitizen } from "@/features/citizens/accounts";
import { confirmOwner } from "@/features/citizens/reauth";
import { currentCitizen, endOtherCitizenSessions } from "@/features/citizens/session";
import { appUrl, canSendMail, oauthLinkMail, sendMail } from "@/server/mail";
import { fail, json } from "@/server/http/responses";
import { sameOrigin } from "@/server/security/csrf";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

const input = z.object({
  provider: z.enum(OAUTH_PROVIDERS),
  password: z.string().min(1).max(1024).optional(),
  code: z.string().trim().min(1).max(32).optional(),
});

// Signs the other devices out too, so somebody at a borrowed browser could throw the owner out and
// stay in. That's why the owner is confirmed first, like for connecting.
async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const citizen = await currentCitizen();
  if (!citizen) return fail(401, "Autentifică-te din nou.");

  const parsed = input.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Furnizor invalid.");
  const { provider, ...proof } = parsed.data;

  const refused = await confirmOwner(citizen.id, "citizen.oauth_unlink", proof);
  if (refused) return refused;

  const outcome = await unlinkIdentity(citizen.id, provider);
  if (outcome === "not_linked") {
    return fail(404, "Această metodă nu este conectată la contul tău.");
  }
  if (outcome === "last_method") {
    return fail(
      400,
      "Nu poți deconecta singura metodă de autentificare. Setează mai întâi o parolă sau conectează un alt cont."
    );
  }

  // Whoever came in with the provider's account may still be signed in on another device.
  await endOtherCitizenSessions(citizen.id);
  await auditCitizen("citizen.oauth_unlink", "success", citizen.id, { provider });

  const base = appUrl(req);
  if (base && canSendMail()) {
    after(async () => {
      try {
        await sendMail(oauthLinkMail(citizen.email, providerLabels[provider], false, base));
      } catch (err) {
        console.error("oauth unlink email failed", err);
      }
    });
  }

  return json({ ok: true });
}

export const POST = safeRoute(handlePost);
