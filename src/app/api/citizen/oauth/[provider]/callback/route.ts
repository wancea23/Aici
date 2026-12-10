import { after, NextResponse } from "next/server";
import {
  exchangeCodeForProfile,
  isOAuthProvider,
  providerConfig,
  providerLabels,
  type OAuthProvider,
} from "@/features/oauth/providers";
import { decideOAuthLink, decideOAuthLogin, type OAuthErrorCode } from "@/features/oauth/decision";
import {
  consumeOAuthState,
  createOAuthCitizen,
  findEmailOwnerForOAuth,
  findIdentityUser,
  linkIdentityDirect,
  listCitizenIdentities,
  startPendingLink,
} from "@/features/oauth/store";
import { auditCitizen } from "@/features/citizens/accounts";
import { currentCitizen, startCitizenSession } from "@/features/citizens/session";
import { startLoginChallenge } from "@/features/two-factor/challenge";
import { appUrl, canSendMail, oauthLinkMail, sendMail } from "@/server/mail";
import { safeNext } from "@/server/http/redirect";
import { fail } from "@/server/http/responses";
import { providerIndex } from "@/server/security/crypto";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

function redirect(base: string, path: string) {
  return NextResponse.redirect(new URL(path, base), {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
}

function errorPath(mode: "login" | "link", code: OAuthErrorCode, provider: OAuthProvider) {
  if (mode === "link") {
    return `/profile?oauth_error=${code}&provider=${provider}#setari`;
  }
  return `/sign-in?oauth_error=${code}&provider=${provider}`;
}

function notifyLinked(base: string, email: string, provider: OAuthProvider) {
  if (!canSendMail()) return;
  after(async () => {
    try {
      await sendMail(oauthLinkMail(email, providerLabels[provider], true, base));
    } catch (err) {
      console.error("oauth link email failed", err);
    }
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
    return redirect(fallbackOrigin, errorPath("login", "not_configured", provider));
  }

  // Always consume the one-time state first so replay is impossible even on error paths.
  const state = await consumeOAuthState(provider, url.searchParams.get("state"));
  if (!state) {
    await auditCitizen("citizen.oauth_callback", "failure", undefined, { provider, reason: "state_invalid" });
    return redirect(base, errorPath("login", "state_invalid", provider));
  }

  if (url.searchParams.get("error")) {
    await auditCitizen("citizen.oauth_callback", "failure", state.userId ?? undefined, {
      provider,
      reason: "cancelled",
    });
    return redirect(base, errorPath(state.mode, "cancelled", provider));
  }

  const code = url.searchParams.get("code");
  if (!code || code.length > 2048) {
    await auditCitizen("citizen.oauth_callback", "failure", state.userId ?? undefined, {
      provider,
      reason: "missing_code",
    });
    return redirect(base, errorPath(state.mode, "provider_error", provider));
  }

  const redirectUri = `${base}/api/citizen/oauth/${provider}/callback`;
  let profile;
  try {
    profile = await exchangeCodeForProfile(config, { code, redirectUri, codeVerifier: state.codeVerifier });
  } catch (err) {
    console.error("oauth profile exchange failed", provider, err);
    await auditCitizen("citizen.oauth_callback", "failure", state.userId ?? undefined, {
      provider,
      reason: "exchange_failed",
    });
    return redirect(base, errorPath(state.mode, "provider_error", provider));
  }

  const subjectHash = providerIndex(provider, profile.providerUserId);
  const safeDestination = safeNext(state.nextPath, "/");

  // Linking flow initiated from /profile while signed in.
  if (state.mode === "link") {
    const citizen = await currentCitizen();
    if (!citizen || citizen.id !== state.userId) {
      await auditCitizen("citizen.oauth_link", "failure", state.userId ?? undefined, {
        provider,
        reason: "session_required",
      });
      return redirect(base, errorPath("login", "session_required", provider));
    }

    const [existingIdentity, ownIdentities] = await Promise.all([
      findIdentityUser(provider, subjectHash),
      listCitizenIdentities(citizen.id),
    ]);
    const decision = decideOAuthLink({
      currentUserId: citizen.id,
      existingIdentityUserId: existingIdentity?.id ?? null,
      alreadyHasProvider: ownIdentities.some((item) => item.provider === provider),
    });

    if (decision.action === "reject") {
      await auditCitizen("citizen.oauth_link", "failure", citizen.id, { provider, reason: decision.error });
      return redirect(base, errorPath("link", decision.error, provider));
    }
    if (decision.action === "already_linked_self") {
      return redirect(base, `/profile?oauth_linked=${provider}#setari`);
    }

    const linked = await linkIdentityDirect({
      userId: citizen.id,
      provider,
      providerUserHash: subjectHash,
      providerEmail: profile.email,
    });
    if (linked === "linked") {
      await auditCitizen("citizen.oauth_link", "success", citizen.id, { provider, mode: "profile" });
      notifyLinked(base, citizen.email, provider);
      return redirect(base, `/profile?oauth_linked=${provider}#setari`);
    }
    if (linked === "already_self") {
      return redirect(base, `/profile?oauth_linked=${provider}#setari`);
    }
    await auditCitizen("citizen.oauth_link", "failure", citizen.id, { provider, reason: linked });
    return redirect(base, errorPath("link", linked, provider));
  }

  // Standard sign-in / sign-up flow.
  const existingIdentityUser = await findIdentityUser(provider, subjectHash);
  const emailOwner =
    !existingIdentityUser && profile.email && profile.emailVerified
      ? await findEmailOwnerForOAuth(profile.email, provider)
      : null;

  const decision = decideOAuthLogin({
    existingIdentityUser,
    emailOwner,
    email: profile.email,
    emailVerified: profile.emailVerified,
  });

  if (decision.action === "sign_in") {
    // Social login never bypasses Aici's own TOTP two-step sign in.
    if (decision.twoFactor) {
      await startLoginChallenge("citizen", decision.userId);
      await auditCitizen("citizen.oauth_login_first_factor", "success", decision.userId, { provider });
      return redirect(base, `/sign-in?step=code&next=${encodeURIComponent(safeDestination)}`);
    }
    await startCitizenSession(decision.userId);
    await auditCitizen("citizen.oauth_login", "success", decision.userId, { provider });
    return redirect(base, safeDestination);
  }

  if (decision.action === "create_user") {
    if (!profile.email) {
      return redirect(base, errorPath("login", "unverified_email", provider));
    }
    const created = await createOAuthCitizen({
      email: profile.email,
      provider,
      providerUserHash: subjectHash,
      providerEmail: profile.email,
    });
    if (created === "email_exists") {
      await auditCitizen("citizen.oauth_signup", "failure", undefined, { provider, reason: "race_email_exists" });
      return redirect(base, errorPath("login", "other_provider_exists", provider));
    }
    await startCitizenSession(created.id);
    await auditCitizen("citizen.oauth_signup", "success", created.id, { provider });
    return redirect(base, safeDestination);
  }

  if (decision.action === "require_password_link") {
    await startPendingLink({
      userId: decision.userId,
      provider,
      providerUserHash: subjectHash,
      providerEmail: profile.email,
      nextPath: safeDestination,
    });
    await auditCitizen("citizen.oauth_link_required", "success", decision.userId, { provider });
    return redirect(base, "/sign-in/link");
  }

  await auditCitizen("citizen.oauth_login", "failure", emailOwner?.id, { provider, reason: decision.error });
  return redirect(base, errorPath("login", decision.error, provider));
}

export const GET = safeRoute(handleGet);
