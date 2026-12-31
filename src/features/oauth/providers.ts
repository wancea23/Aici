import "server-only";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { OAUTH_PROVIDERS, type OAuthProvider } from "@/features/oauth/labels";

export { OAUTH_PROVIDERS, isOAuthProvider, providerLabels, type OAuthProvider } from "@/features/oauth/labels";

export type ProviderConfig = {
  provider: OAuthProvider;
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  emailsUrl?: string;
  scope: string;
};

export type OAuthProfile = {
  provider: OAuthProvider;
  providerUserId: string;
  email: string | null;
  emailVerified: boolean;
};

const ENV_PREFIX: Record<OAuthProvider, string> = {
  google: "GOOGLE",
  facebook: "FACEBOOK",
  github: "GITHUB",
};

const LIVE_ENDPOINTS: Record<
  OAuthProvider,
  { authorizeUrl: string; tokenUrl: string; userInfoUrl: string; emailsUrl?: string; scope: string }
> = {
  google: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    userInfoUrl: "https://openidconnect.googleapis.com/v1/userinfo",
    scope: "openid email profile",
  },
  facebook: {
    authorizeUrl: "https://www.facebook.com/v22.0/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/v22.0/oauth/access_token",
    userInfoUrl: "https://graph.facebook.com/v22.0/me",
    scope: "email,public_profile",
  },
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userInfoUrl: "https://api.github.com/user",
    emailsUrl: "https://api.github.com/user/emails",
    scope: "read:user user:email",
  },
};

const TIMEOUT_MS = 10_000;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// RFC 7636 PKCE (S256): 32 random bytes base64url = 43 characters.
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier) };
}

// Meta Graph API appsecret_proof = HMAC-SHA256(access_token, app_secret) hex.
export function facebookAppSecretProof(accessToken: string, clientSecret: string): string {
  return createHmac("sha256", clientSecret).update(accessToken).digest("hex");
}

// Local-only test hook for CI integration tests. Strictly refuses any non-loopback host
// so a misconfigured environment variable can never redirect token exchanges off-box (SSRF).
export function parseLoopbackTestBase(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

let testBaseReported = false;

export function providerConfig(
  provider: OAuthProvider,
  env: Record<string, string | undefined> = process.env
): ProviderConfig | null {
  const prefix = ENV_PREFIX[provider];
  const clientId = env[`${prefix}_CLIENT_ID`]?.trim();
  const clientSecret = env[`${prefix}_CLIENT_SECRET`]?.trim();
  if (!clientId || !clientSecret) return null;

  const live = LIVE_ENDPOINTS[provider];
  // Never on Vercel, where the real visitors are. NODE_ENV can't tell, CI tests a production build.
  const testBase = env.VERCEL ? null : parseLoopbackTestBase(env.OAUTH_TEST_BASE_URL);
  if (testBase) {
    if (!testBaseReported) {
      console.warn(`OAUTH_TEST_BASE_URL is set: whatever runs on ${testBase} decides who signs in. Only for tests.`);
      testBaseReported = true;
    }
    return {
      provider,
      clientId,
      clientSecret,
      authorizeUrl: `${testBase}/${provider}/authorize`,
      tokenUrl: `${testBase}/${provider}/token`,
      userInfoUrl: `${testBase}/${provider}/userinfo`,
      ...(provider === "github" ? { emailsUrl: `${testBase}/github/emails` } : {}),
      scope: live.scope,
    };
  }

  return { provider, clientId, clientSecret, ...live };
}

export function configuredProviders(env: Record<string, string | undefined> = process.env): OAuthProvider[] {
  return OAUTH_PROVIDERS.filter((p) => providerConfig(p, env) !== null);
}

export function buildAuthorizeUrl(
  config: ProviderConfig,
  params: { redirectUri: string; state: string; codeChallenge: string }
): string {
  const url = new URL(config.authorizeUrl);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", config.scope);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (config.provider === "google") {
    // Let people on a shared browser choose which Google account to use.
    url.searchParams.set("prompt", "select_account");
  }
  return url.toString();
}

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  if (clean.length === 0 || clean.length > 254 || !EMAIL_SHAPE.test(clean)) return null;
  return clean;
}

// Exchanges the one-time authorization code + PKCE verifier for a short-lived access token,
// reads only the immutable user ID and verified email, and immediately discards the token.
export async function exchangeCodeForProfile(
  config: ProviderConfig,
  params: { code: string; redirectUri: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch
): Promise<OAuthProfile> {
  const tokenBody = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
    grant_type: "authorization_code",
  });

  const tokenRes = await fetchImpl(config.tokenUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Aici",
    },
    body: tokenBody.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!tokenRes.ok) {
    throw new Error(`${config.provider} token exchange failed (${tokenRes.status})`);
  }

  const tokenJson = (await tokenRes.json().catch(() => null)) as { access_token?: unknown; error?: unknown } | null;
  if (!tokenJson || typeof tokenJson.access_token !== "string" || tokenJson.access_token.length === 0) {
    throw new Error(`${config.provider} token response missing access_token`);
  }
  const accessToken = tokenJson.access_token;

  if (config.provider === "google") {
    return fetchGoogleProfile(config, accessToken, fetchImpl);
  }
  if (config.provider === "facebook") {
    return fetchFacebookProfile(config, accessToken, fetchImpl);
  }
  return fetchGitHubProfile(config, accessToken, fetchImpl);
}

async function fetchGoogleProfile(
  config: ProviderConfig,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<OAuthProfile> {
  const res = await fetchImpl(config.userInfoUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`google userinfo failed (${res.status})`);
  const data = (await res.json().catch(() => null)) as {
    sub?: unknown;
    email?: unknown;
    email_verified?: unknown;
  } | null;
  const sub = typeof data?.sub === "string" ? data.sub.trim() : "";
  if (!sub) throw new Error("google userinfo missing sub");

  const email = normalizeEmail(data?.email);
  return {
    provider: "google",
    providerUserId: sub,
    email,
    emailVerified: data?.email_verified === true && email !== null,
  };
}

async function fetchFacebookProfile(
  config: ProviderConfig,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<OAuthProfile> {
  const url = new URL(config.userInfoUrl);
  url.searchParams.set("fields", "id,email");
  url.searchParams.set("appsecret_proof", facebookAppSecretProof(accessToken, config.clientSecret));

  const res = await fetchImpl(url.toString(), {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`facebook userinfo failed (${res.status})`);
  const data = (await res.json().catch(() => null)) as { id?: unknown; email?: unknown } | null;
  const id = typeof data?.id === "string" ? data.id.trim() : "";
  if (!id) throw new Error("facebook userinfo missing id");

  // Facebook only returns the email field when the address is confirmed on the account;
  // phone-only accounts omit it completely.
  const email = normalizeEmail(data?.email);
  return {
    provider: "facebook",
    providerUserId: id,
    email,
    emailVerified: email !== null,
  };
}

async function fetchGitHubProfile(
  config: ProviderConfig,
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<OAuthProfile> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "Aici",
  };
  const [userRes, emailsRes] = await Promise.all([
    fetchImpl(config.userInfoUrl, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }),
    fetchImpl(config.emailsUrl ?? "https://api.github.com/user/emails", {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }),
  ]);
  if (!userRes.ok) throw new Error(`github user failed (${userRes.status})`);
  if (!emailsRes.ok) throw new Error(`github emails failed (${emailsRes.status})`);

  const user = (await userRes.json().catch(() => null)) as { id?: unknown } | null;
  const id =
    typeof user?.id === "number" && Number.isSafeInteger(user.id)
      ? String(user.id)
      : typeof user?.id === "string"
        ? user.id.trim()
        : "";
  if (!id) throw new Error("github user missing id");

  const emails = (await emailsRes.json().catch(() => null)) as
    | Array<{ email?: unknown; primary?: unknown; verified?: unknown }>
    | null;
  const primaryVerified = Array.isArray(emails)
    ? emails.find((item) => item?.primary === true && item?.verified === true)
    : undefined;
  const email = normalizeEmail(primaryVerified?.email);

  return {
    provider: "github",
    providerUserId: id,
    email,
    emailVerified: email !== null,
  };
}

const WARN_EVERY_MS = 10 * 60 * 1000;
let warnedAt = 0;

// Anybody can open the return address without a sign in, so that writes no audit row. But it also
// happens to everybody when APP_URL is not the address the site is used at, and then the team has to
// find out. So one line in the server log, at most every 10 minutes, or a stranger could fill it.
export function warnNoCookie(provider: string) {
  if (Date.now() - warnedAt < WARN_EVERY_MS) return;
  warnedAt = Date.now();
  console.warn(`oauth return from ${provider} without our cookie. If this keeps coming back, check APP_URL.`);
}
