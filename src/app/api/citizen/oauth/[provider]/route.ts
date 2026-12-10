import { NextResponse } from "next/server";
import { buildAuthorizeUrl, isOAuthProvider, providerConfig } from "@/features/oauth/providers";
import { startOAuthFlow } from "@/features/oauth/store";
import { currentCitizen } from "@/features/citizens/session";
import { appUrl } from "@/server/mail";
import { safeNext } from "@/server/http/redirect";
import { clientInfo } from "@/server/http/request";
import { fail, tooMany } from "@/server/http/responses";
import { hit, rules } from "@/server/security/rate-limit";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

function redirect(base: string, path: string) {
  return NextResponse.redirect(new URL(path, base), {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
}

async function handleGet(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return fail(404, "Furnizor necunoscut.");

  const url = new URL(req.url);
  const base = appUrl(req);
  const fallbackOrigin = base ?? url.origin;

  const config = providerConfig(provider);
  if (!base || !config) {
    return redirect(fallbackOrigin, `/sign-in?oauth_error=not_configured&provider=${provider}`);
  }

  const limit = await hit(rules.oauthStartIp, clientInfo(req).ip ?? "unknown");
  if (limit.blocked) return tooMany(limit.retryAfter);

  const mode = url.searchParams.get("mode") === "link" ? "link" : "login";
  let userId: string | null = null;
  let nextPath = safeNext(url.searchParams.get("next"), "/");

  if (mode === "link") {
    const citizen = await currentCitizen();
    if (!citizen) {
      return redirect(base, "/sign-in?next=%2Fprofile");
    }
    userId = citizen.id;
    nextPath = "/profile#setari";
  }

  const { state, codeChallenge } = await startOAuthFlow({ provider, mode, userId, nextPath });
  const redirectUri = `${base}/api/citizen/oauth/${provider}/callback`;
  const authorizeUrl = buildAuthorizeUrl(config, { redirectUri, state, codeChallenge });

  return NextResponse.redirect(authorizeUrl, {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
}

export const GET = safeRoute(handleGet);
