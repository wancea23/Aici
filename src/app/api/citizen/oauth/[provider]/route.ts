import { NextResponse } from "next/server";
import { z } from "zod";
import { pageRoute, redirectTo } from "@/features/oauth/page-route";
import { buildAuthorizeUrl, isOAuthProvider, providerConfig, providerLabels } from "@/features/oauth/providers";
import { startOAuthFlow } from "@/features/oauth/store";
import { currentCitizen } from "@/features/citizens/session";
import { appUrl } from "@/server/mail";
import { readJson } from "@/server/http/read-json";
import { safeNext } from "@/server/http/redirect";
import { limitKey } from "@/server/http/request";
import { fail, json, tooMany } from "@/server/http/responses";
import { confirmOwner } from "@/features/citizens/reauth";
import { sameOrigin } from "@/server/security/csrf";
import { hit, rules } from "@/server/security/rate-limit";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

// The provider always sends people back to APP_URL, and the cookie that has to be there on the
// return belongs to the address where the sign in started. So both must be the same one.
function onAppUrl(req: Request, base: string) {
  return req.headers.get("host") === new URL(base).host;
}

async function handleGet(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return fail(404, "Furnizor necunoscut.");

  const url = new URL(req.url);
  const base = appUrl(req);
  const fallbackOrigin = base ?? url.origin;

  const config = providerConfig(provider);
  if (!base || !config) {
    return redirectTo(fallbackOrigin, `/sign-in?oauth_error=not_configured&provider=${provider}`);
  }

  // Connecting a provider to an account is the POST below, never a plain link.
  if (url.searchParams.get("mode") === "link") return redirectTo(base, "/profile#setari");

  const nextPath = safeNext(url.searchParams.get("next"), "/");
  // At most one move: if APP_URL itself forwards somewhere else, this would go round forever.
  if (!onAppUrl(req, base) && !url.searchParams.has("moved")) {
    return redirectTo(base, `/api/citizen/oauth/${provider}?moved=1&next=${encodeURIComponent(nextPath)}`);
  }

  const limit = await hit(rules.oauthStartIp, limitKey(req));
  if (limit.blocked) return redirectTo(base, `/sign-in?oauth_error=too_many&provider=${provider}`);

  const { state, codeChallenge } = await startOAuthFlow({ provider, mode: "login", userId: null, nextPath });
  const redirectUri = `${base}/api/citizen/oauth/${provider}/callback`;
  const authorizeUrl = buildAuthorizeUrl(config, { redirectUri, state, codeChallenge });

  return NextResponse.redirect(authorizeUrl, {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
}

const linkInput = z.object({
  password: z.string().min(1).max(1024).optional(),
  code: z.string().trim().min(1).max(32).optional(),
});

// Connects a provider to the signed in account from /profile. A new way to sign in outlives the
// session it was added from, so the owner is confirmed first, like when turning on 2FA.
async function handlePost(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const { provider } = await params;
  if (!isOAuthProvider(provider)) return fail(404, "Furnizor necunoscut.");

  const citizen = await currentCitizen();
  if (!citizen) return fail(401, "Autentifică-te din nou.");

  const base = appUrl(req);
  const config = providerConfig(provider);
  if (!base || !config) return fail(503, "Această metodă de conectare nu este activă momentan.");
  if (!onAppUrl(req, base)) {
    return fail(400, `Contul ${providerLabels[provider]} se conectează de pe adresa principală a site-ului: ${base}/profile`);
  }

  const parsed = linkInput.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Scrie parola contului tău Aici.");

  const limit = await hit(rules.oauthStartIp, limitKey(req));
  if (limit.blocked) return tooMany(limit.retryAfter);

  const refused = await confirmOwner(citizen.id, "citizen.oauth_link", parsed.data);
  if (refused) return refused;

  const { state, codeChallenge } = await startOAuthFlow({
    provider,
    mode: "link",
    userId: citizen.id,
    nextPath: "/profile#setari",
  });
  const redirectUri = `${base}/api/citizen/oauth/${provider}/callback`;
  return json({ url: buildAuthorizeUrl(config, { redirectUri, state, codeChallenge }) });
}

export const GET = pageRoute(handleGet);
export const POST = safeRoute(handlePost);
