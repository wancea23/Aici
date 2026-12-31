import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildAuthorizeUrl,
  configuredProviders,
  createPkce,
  exchangeCodeForProfile,
  facebookAppSecretProof,
  isOAuthProvider,
  parseLoopbackTestBase,
  pkceChallenge,
  providerConfig,
  warnNoCookie,
} from "../../src/features/oauth/providers";
import {
  canUnlinkProvider,
  decideOAuthLink,
  decideOAuthLogin,
  maskEmail,
  oauthErrorMessage,
} from "../../src/features/oauth/decision";

test("returns without our cookie leave one line in the server log every 10 minutes, without personal data", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const warn = t.mock.method(console, "warn", () => {});
  for (let i = 0; i < 100; i++) warnNoCookie("google");
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments.join(" "), "oauth return from google without our cookie. If this keeps coming back, check APP_URL.");
  t.mock.timers.tick(10 * 60 * 1000);
  for (let i = 0; i < 100; i++) warnNoCookie("google");
  assert.equal(warn.mock.callCount(), 2);
});

test("PKCE S256 follows RFC 7636 and facebookAppSecretProof computes HMAC-SHA256 hex", () => {
  const { verifier, challenge } = createPkce();
  assert.equal(verifier.length, 43);
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  // RFC 7636 Appendix B test vector
  assert.equal(
    pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  );

  const proof = facebookAppSecretProof("EAA-test-token", "secret-123");
  assert.match(proof, /^[0-9a-f]{64}$/);
  assert.notEqual(proof, facebookAppSecretProof("EAA-test-token", "other-secret"));
});

test("provider configs require both id and secret, and test base URL only accepts loopback", () => {
  assert.equal(isOAuthProvider("google"), true);
  assert.equal(isOAuthProvider("facebook"), true);
  assert.equal(isOAuthProvider("github"), true);
  assert.equal(isOAuthProvider("apple"), false);

  assert.equal(parseLoopbackTestBase("http://127.0.0.1:3099/path"), "http://127.0.0.1:3099");
  assert.equal(parseLoopbackTestBase("http://localhost:4000"), "http://localhost:4000");
  assert.equal(parseLoopbackTestBase("https://evil.example"), null);
  assert.equal(parseLoopbackTestBase("http://169.254.169.254"), null);
  assert.equal(parseLoopbackTestBase("https://127.0.0.1:3099"), null);

  const env = {
    GOOGLE_CLIENT_ID: "g-id",
    GOOGLE_CLIENT_SECRET: "g-sec",
    FACEBOOK_CLIENT_ID: "fb-id",
    FACEBOOK_CLIENT_SECRET: "",
    GITHUB_CLIENT_ID: "gh-id",
    GITHUB_CLIENT_SECRET: "gh-sec",
  };
  assert.deepEqual(configuredProviders(env), ["google", "github"]);
  assert.equal(providerConfig("facebook", env), null);

  const googleCfg = providerConfig("google", env)!;
  const authUrl = new URL(
    buildAuthorizeUrl(googleCfg, {
      redirectUri: "https://aici.md/api/citizen/oauth/google/callback",
      state: "state-123",
      codeChallenge: "chal-123",
    })
  );
  assert.equal(authUrl.origin, "https://accounts.google.com");
  assert.equal(authUrl.searchParams.get("code_challenge"), "chal-123");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("prompt"), "select_account");
  assert.equal(authUrl.searchParams.get("scope"), "openid email profile");
});

test("the test provider is loud when it is on, and never on at Vercel", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const env = { GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-sec", OAUTH_TEST_BASE_URL: "http://127.0.0.1:3099" };

  const live = providerConfig("google", { ...env, VERCEL: "1" })!;
  assert.equal(live.tokenUrl, "https://oauth2.googleapis.com/token");
  assert.equal(warn.mock.callCount(), 0);

  assert.equal(providerConfig("google", env)!.tokenUrl, "http://127.0.0.1:3099/google/token");
  providerConfig("google", env);
  assert.equal(warn.mock.callCount(), 1, "said once, not on every sign in");
  assert.match(String(warn.mock.calls[0].arguments[0]), /OAUTH_TEST_BASE_URL/);
});

test("exchangeCodeForProfile parses Google, Facebook (with appsecret_proof), and GitHub verified primary email", async () => {
  const seen: { url: string; headers: Headers; body?: string }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = new URL(url);
    seen.push({ url, headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : undefined });

    if (parsed.pathname.endsWith("/token") || parsed.pathname.endsWith("/access_token")) {
      return new Response(JSON.stringify({ access_token: "tok-123" }), { status: 200 });
    }
    if (parsed.hostname === "openidconnect.googleapis.com" && parsed.pathname === "/v1/userinfo") {
      return new Response(JSON.stringify({ sub: "g-sub-1", email: "Ana@Gmail.com", email_verified: true }), { status: 200 });
    }
    if (parsed.hostname === "graph.facebook.com" && parsed.pathname === "/v22.0/me") {
      // Phone-only Facebook account (no email returned)
      return new Response(JSON.stringify({ id: "fb-99" }), { status: 200 });
    }
    if (parsed.hostname === "api.github.com" && parsed.pathname === "/user") {
      return new Response(JSON.stringify({ id: 4242, email: null }), { status: 200 });
    }
    if (parsed.hostname === "api.github.com" && parsed.pathname === "/user/emails") {
      return new Response(
        JSON.stringify([
          { email: "unverified@example.com", primary: false, verified: false },
          { email: "Primary@GitHub.test", primary: true, verified: true },
        ]),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  };

  const env = {
    GOOGLE_CLIENT_ID: "g-id",
    GOOGLE_CLIENT_SECRET: "g-sec",
    FACEBOOK_CLIENT_ID: "fb-id",
    FACEBOOK_CLIENT_SECRET: "fb-sec",
    GITHUB_CLIENT_ID: "gh-id",
    GITHUB_CLIENT_SECRET: "gh-sec",
  };

  const google = await exchangeCodeForProfile(
    providerConfig("google", env)!,
    { code: "c1", redirectUri: "http://localhost/cb", codeVerifier: "v1" },
    fakeFetch
  );
  assert.deepEqual(google, { provider: "google", providerUserId: "g-sub-1", email: "ana@gmail.com", emailVerified: true });

  const fb = await exchangeCodeForProfile(
    providerConfig("facebook", env)!,
    { code: "c2", redirectUri: "http://localhost/cb", codeVerifier: "v2" },
    fakeFetch
  );
  assert.deepEqual(fb, { provider: "facebook", providerUserId: "fb-99", email: null, emailVerified: false });
  const fbMeCall = seen.find((c) => {
    const u = new URL(c.url);
    return u.hostname === "graph.facebook.com" && u.pathname === "/v22.0/me";
  })!;
  assert.equal(new URL(fbMeCall.url).searchParams.get("appsecret_proof"), facebookAppSecretProof("tok-123", "fb-sec"));

  const gh = await exchangeCodeForProfile(
    providerConfig("github", env)!,
    { code: "c3", redirectUri: "http://localhost/cb", codeVerifier: "v3" },
    fakeFetch
  );
  assert.deepEqual(gh, { provider: "github", providerUserId: "4242", email: "primary@github.test", emailVerified: true });
});

test("decideOAuthLogin prevents pre-hijacking and resolves every account conflict case", () => {
  // 1. Returning linked user signs in even if provider stops returning an email.
  assert.deepEqual(
    decideOAuthLogin({
      existingIdentityUser: { id: "u1" },
      emailOwner: null,
      email: null,
      emailVerified: false,
    }),
    { action: "sign_in", userId: "u1" }
  );

  // 2. New identity with unverified or missing email is rejected.
  assert.deepEqual(
    decideOAuthLogin({
      existingIdentityUser: null,
      emailOwner: null,
      email: "user@example.com",
      emailVerified: false,
    }),
    { action: "reject", error: "unverified_email" }
  );

  // 3. Brand-new verified email creates a new citizen user.
  assert.deepEqual(
    decideOAuthLogin({
      existingIdentityUser: null,
      emailOwner: null,
      email: "new@example.com",
      emailVerified: true,
    }),
    { action: "create_user" }
  );

  // 4. Existing password account with matching email MUST confirm password (no auto-link!).
  assert.deepEqual(
    decideOAuthLogin({
      existingIdentityUser: null,
      emailOwner: { id: "u2", localAuth: true, alreadyHasProvider: false },
      email: "existing@example.com",
      emailVerified: true,
    }),
    { action: "require_password_link", userId: "u2" }
  );

  // 5. Existing account that already bound another identity of the same provider is rejected.
  assert.deepEqual(
    decideOAuthLogin({
      existingIdentityUser: null,
      emailOwner: { id: "u2", localAuth: true, alreadyHasProvider: true },
      email: "existing@example.com",
      emailVerified: true,
    }),
    { action: "reject", error: "provider_already_bound" }
  );

  // 6. Existing OAuth-only account created via another provider does NOT auto-merge.
  assert.deepEqual(
    decideOAuthLogin({
      existingIdentityUser: null,
      emailOwner: { id: "u3", localAuth: false, alreadyHasProvider: false },
      email: "oauth@example.com",
      emailVerified: true,
    }),
    { action: "reject", error: "other_provider_exists" }
  );
});

test("decideOAuthLink, canUnlinkProvider, maskEmail and error messages guard linking and lockout", () => {
  assert.deepEqual(
    decideOAuthLink({ currentUserId: "u1", existingIdentityUserId: null, alreadyHasProvider: false }),
    { action: "link" }
  );
  assert.deepEqual(
    decideOAuthLink({ currentUserId: "u1", existingIdentityUserId: "u1", alreadyHasProvider: true }),
    { action: "already_linked_self" }
  );
  assert.deepEqual(
    decideOAuthLink({ currentUserId: "u1", existingIdentityUserId: "u2", alreadyHasProvider: false }),
    { action: "reject", error: "linked_to_other" }
  );
  assert.deepEqual(
    decideOAuthLink({ currentUserId: "u1", existingIdentityUserId: null, alreadyHasProvider: true }),
    { action: "reject", error: "provider_already_bound" }
  );

  // Lockout prevention: cannot remove the last sign-in method.
  assert.equal(canUnlinkProvider({ hasPassword: false, linkedCount: 1 }), false);
  assert.equal(canUnlinkProvider({ hasPassword: false, linkedCount: 2 }), true);
  assert.equal(canUnlinkProvider({ hasPassword: true, linkedCount: 1 }), true);

  assert.equal(maskEmail("andrei@gmail.com"), "an***@gmail.com");
  assert.equal(maskEmail("a@b.md"), "a***@b.md");
  assert.match(oauthErrorMessage("other_provider_exists", "github")!, /GitHub/);
  assert.equal(oauthErrorMessage(undefined), null);
});
