import { after } from "next/server";
import {
  exchangeCodeForProfile,
  isOAuthProvider,
  providerConfig,
  providerLabels,
  type OAuthProvider,
} from "@/features/oauth/providers";
import { decideOAuthLink, decideOAuthLogin, type OAuthErrorCode } from "@/features/oauth/decision";
import { pageRoute, redirectTo } from "@/features/oauth/page-route";
import {
  consumeOAuthState,
  createOAuthCitizen,
  findEmailOwnerForOAuth,
  findIdentityUser,
  linkIdentityDirect,
  listCitizenIdentities,
  startPendingLink,
  startSocialSession,
} from "@/features/oauth/store";
import { auditCitizen } from "@/features/citizens/accounts";
import { currentCitizen, startCitizenSession } from "@/features/citizens/session";
import { startLoginChallenge } from "@/features/two-factor/challenge";
import { appUrl, canSendMail, oauthLinkMail, sendMail } from "@/server/mail";
import { safeNext } from "@/server/http/redirect";
import { limitKey } from "@/server/http/request";
import { fail } from "@/server/http/responses";
import { providerIndex } from "@/server/security/crypto";
import { hit, rules } from "@/server/security/rate-limit";

export const runtime = "nodejs";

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

// Opens the account behind a connected Google, Facebook or GitHub login. Social login never
// bypasses Aici's own TOTP two-step sign in.
async function signIn(
  base: string,
  provider: OAuthProvider,
  subjectHash: string,
  user: { id: string; twoFactor: boolean },
  next: string
) {
  if (user.twoFactor) {
    await startLoginChallenge("citizen", user.id);
    await auditCitizen("citizen.oauth_login_first_factor", "success", user.id, { provider });
    return redirectTo(base, `/sign-in?step=code&next=${encodeURIComponent(next)}`);
  }
  if (!(await startSocialSession(user.id, provider, subjectHash))) {
    await auditCitizen("citizen.oauth_login", "failure", user.id, { provider, reason: "disconnected" });
    return redirectTo(base, errorPath("login", "state_invalid", provider));
  }
  await auditCitizen("citizen.oauth_login", "success", user.id, { provider });
  return redirectTo(base, next);
}

async function handleGet(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return fail(404, "Furnizor necunoscut.");

  const url = new URL(req.url);
  const base = appUrl(req);
  const fallbackOrigin = base ?? url.origin;

  const config = providerConfig(provider);
  if (!base || !config) {
    return redirectTo(fallbackOrigin, errorPath("login", "not_configured", provider));
  }

  // Always consume the one-time state first so replay is impossible even on error paths.
  const state = await consumeOAuthState(provider, url.searchParams.get("state"));
  if (state === "not_started" || state === "invalid") {
    // Anyone can open this address and an audit row can never be deleted. So a visit without our
    // cookie leaves none, and one with a wrong or made up cookie counts like a start.
    if (state === "invalid" && !(await hit(rules.oauthStartIp, limitKey(req))).blocked) {
      await auditCitizen("citizen.oauth_callback", "failure", undefined, { provider, reason: "state_invalid" });
    }
    return redirectTo(base, errorPath("login", "state_invalid", provider));
  }

  const error = url.searchParams.get("error");
  if (error) {
    // access_denied is the person saying no. Anything else is a problem at the provider or in our
    // settings there, so the team has to find it in the server log.
    const reason = error === "access_denied" ? "cancelled" : "provider_error";
    if (reason === "provider_error") {
      console.error("oauth provider answered with an error", provider, error.replace(/[^a-z_]/gi, "").slice(0, 40));
    }
    await auditCitizen("citizen.oauth_callback", "failure", state.userId ?? undefined, { provider, reason });
    return redirectTo(base, errorPath(state.mode, reason, provider));
  }

  const code = url.searchParams.get("code");
  if (!code || code.length > 2048) {
    await auditCitizen("citizen.oauth_callback", "failure", state.userId ?? undefined, {
      provider,
      reason: "missing_code",
    });
    return redirectTo(base, errorPath(state.mode, "provider_error", provider));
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
    return redirectTo(base, errorPath(state.mode, "provider_error", provider));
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
      return redirectTo(base, errorPath("login", "session_required", provider));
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
      return redirectTo(base, errorPath("link", decision.error, provider));
    }
    if (decision.action === "already_linked_self") {
      return redirectTo(base, `/profile?oauth_linked=${provider}#setari`);
    }

    const linked = await linkIdentityDirect({
      userId: citizen.id,
      provider,
      providerUserHash: subjectHash,
    });
    if (linked === "linked") {
      await auditCitizen("citizen.oauth_link", "success", citizen.id, { provider, mode: "profile" });
      notifyLinked(base, citizen.email, provider);
      return redirectTo(base, `/profile?oauth_linked=${provider}#setari`);
    }
    if (linked === "already_self") {
      return redirectTo(base, `/profile?oauth_linked=${provider}#setari`);
    }
    await auditCitizen("citizen.oauth_link", "failure", citizen.id, { provider, reason: linked });
    return redirectTo(base, errorPath("link", linked, provider));
  }

  // Standard sign-in / sign-up flow.
  let existingIdentityUser = await findIdentityUser(provider, subjectHash);
  const emailOwner =
    !existingIdentityUser && profile.email && profile.emailVerified
      ? await findEmailOwnerForOAuth(profile.email, provider)
      : null;
  // One person finishing in two tabs: the other one may have made the account between the two looks.
  if (emailOwner) existingIdentityUser = await findIdentityUser(provider, subjectHash);

  const decision = decideOAuthLogin({
    existingIdentityUser,
    emailOwner,
    email: profile.email,
    emailVerified: profile.emailVerified,
  });

  if (decision.action === "sign_in") {
    return signIn(base, provider, subjectHash, { id: decision.userId, twoFactor: decision.twoFactor }, safeDestination);
  }

  if (decision.action === "create_user") {
    if (!profile.email) {
      return redirectTo(base, errorPath("login", "unverified_email", provider));
    }
    const created = await createOAuthCitizen({
      email: profile.email,
      provider,
      providerUserHash: subjectHash,
    });
    if (created === "exists") {
      // made a moment ago: by the same person in another tab, or with another sign in method
      const winner = await findIdentityUser(provider, subjectHash);
      if (winner) return signIn(base, provider, subjectHash, winner, safeDestination);
      await auditCitizen("citizen.oauth_signup", "failure", undefined, { provider, reason: "race_email_exists" });
      return redirectTo(base, errorPath("login", "other_provider_exists", provider));
    }
    await startCitizenSession(created.id);
    await auditCitizen("citizen.oauth_signup", "success", created.id, { provider });
    return redirectTo(base, safeDestination);
  }

  if (decision.action === "require_password_link") {
    await startPendingLink({
      userId: decision.userId,
      provider,
      providerUserHash: subjectHash,
      nextPath: safeDestination,
    });
    await auditCitizen("citizen.oauth_link_required", "success", decision.userId, { provider });
    return redirectTo(base, "/sign-in/link");
  }

  await auditCitizen("citizen.oauth_login", "failure", emailOwner?.id, { provider, reason: decision.error });
  return redirectTo(base, errorPath("login", decision.error, provider));
}

export const GET = pageRoute(handleGet);
