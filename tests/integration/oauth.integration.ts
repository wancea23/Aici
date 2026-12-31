import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

// End-to-end HTTP tests for citizen OAuth 2.0 + PKCE (Google, Facebook, GitHub) and every
// conflict / pre-hijacking / 2FA / OAuth-only account edge case against a real production build.
//   npm run test:oauth   (needs DATABASE_URL, secrets, BASE_URL, OAUTH_TEST_BASE_URL, and provider vars)
const BASE_URL = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ORIGIN = new URL(BASE_URL).origin;
const dbUrl = process.env.DATABASE_URL ?? "";
const mockBase = process.env.OAUTH_TEST_BASE_URL ?? "http://127.0.0.1:3099";

if (!dbUrl) throw new Error("DATABASE_URL must be set");
if (/neon\.tech/i.test(dbUrl) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
  throw new Error("Refusing to run OAuth integration tests against Neon.");
}

const loadOwner = () => import("../../src/server/db/owner");
const loadTotp = () => import("../../src/server/security/totp");

type MockUser = {
  id: string;
  email?: string | null;
  emailVerified?: boolean;
  cancel?: boolean;
};

let nextMockUser: MockUser = { id: "unset" };
const issuedCodes = new Map<string, { provider: string; codeChallenge: string; user: MockUser }>();
const issuedTokens = new Map<string, { provider: string; user: MockUser }>();
let mockServer: Server | null = null;

const expectedSecret: Record<string, string> = {
  google: process.env.GOOGLE_CLIENT_SECRET ?? "ci-google-secret",
  facebook: process.env.FACEBOOK_CLIENT_SECRET ?? "ci-facebook-secret",
  github: process.env.GITHUB_CLIENT_SECRET ?? "ci-github-secret",
};

const createdCitizenIds: string[] = [];
const touchedEmails: string[] = [];

function startMockOAuthServer(): Promise<Server> {
  const port = Number(new URL(mockBase).port || 3099);
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", mockBase);
    const parts = reqUrl.pathname.split("/").filter(Boolean);
    const [provider, endpoint] = parts;

    if (req.method === "GET" && endpoint === "authorize") {
      const redirectUri = reqUrl.searchParams.get("redirect_uri") ?? "";
      const state = reqUrl.searchParams.get("state") ?? "";
      const challenge = reqUrl.searchParams.get("code_challenge") ?? "";
      const method = reqUrl.searchParams.get("code_challenge_method") ?? "";
      assert.equal(method, "S256", `${provider} authorize must use PKCE S256`);
      assert.ok(challenge.length >= 43, `${provider} authorize must carry code_challenge`);

      const cb = new URL(redirectUri);
      cb.searchParams.set("state", state);
      if (nextMockUser.cancel) {
        cb.searchParams.set("error", "access_denied");
      } else {
        const code = `code-${randomUUID()}`;
        issuedCodes.set(code, { provider, codeChallenge: challenge, user: { ...nextMockUser } });
        cb.searchParams.set("code", code);
      }
      res.writeHead(302, { Location: cb.toString() });
      res.end();
      return;
    }

    if (req.method === "POST" && endpoint === "token") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = new URLSearchParams(raw);
        const code = body.get("code") ?? "";
        const verifier = body.get("code_verifier") ?? "";
        const secret = body.get("client_secret") ?? "";
        const entry = issuedCodes.get(code);
        issuedCodes.delete(code);

        if (!entry || entry.provider !== provider || secret !== expectedSecret[provider]) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const computed = createHash("sha256").update(verifier).digest("base64url");
        if (computed !== entry.codeChallenge) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_code_verifier" }));
          return;
        }
        const token = `tok-${randomUUID()}`;
        issuedTokens.set(token, { provider, user: entry.user });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: token, token_type: "bearer" }));
      });
      return;
    }

    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const tokenEntry = issuedTokens.get(token);
    if (!tokenEntry || tokenEntry.provider !== provider) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token" }));
      return;
    }

    if (provider === "google" && endpoint === "userinfo") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          sub: tokenEntry.user.id,
          email: tokenEntry.user.email ?? undefined,
          email_verified: tokenEntry.user.emailVerified ?? false,
        })
      );
      return;
    }

    if (provider === "facebook" && endpoint === "userinfo") {
      const proof = reqUrl.searchParams.get("appsecret_proof") ?? "";
      const expectedProof = createHmac("sha256", expectedSecret.facebook).update(token).digest("hex");
      if (proof !== expectedProof) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_appsecret_proof" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: tokenEntry.user.id,
          ...(tokenEntry.user.email ? { email: tokenEntry.user.email } : {}),
        })
      );
      return;
    }

    if (provider === "github" && endpoint === "userinfo") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: Number(tokenEntry.user.id) || tokenEntry.user.id, email: null }));
      return;
    }

    if (provider === "github" && endpoint === "emails") {
      res.writeHead(200, { "Content-Type": "application/json" });
      const list = tokenEntry.user.email
        ? [{ email: tokenEntry.user.email, primary: true, verified: tokenEntry.user.emailVerified ?? false }]
        : [];
      res.end(JSON.stringify(list));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

class Jar {
  private cookies = new Map<string, string>();

  store(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0];
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1);
      if (value === "" || /max-age=0/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  has(part: string) {
    return [...this.cookies.keys()].some((name) => name.includes(part));
  }

  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

async function postJson(jar: Jar, path: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: jar.header() },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  jar.store(res);
  return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

type Provider = "google" | "facebook" | "github";

// Walks the full browser redirect cycle: start -> mock provider authorize -> callback.
async function runOAuthFlow(jar: Jar, provider: Provider, user: MockUser, query = "") {
  const startRes = await fetch(`${BASE_URL}/api/citizen/oauth/${provider}${query}`, {
    headers: { Cookie: jar.header() },
    redirect: "manual",
  });
  jar.store(startRes);
  assert.equal(startRes.status, 302, `start ${provider} should redirect`);
  return finishOAuthFlow(jar, provider, user, startRes.headers.get("location")!);
}

// The same cycle started from /profile, where the owner confirms with the password first.
async function runLinkFlow(jar: Jar, provider: Provider, user: MockUser, proof: Record<string, string> = {}) {
  const start = await postJson(jar, `/api/citizen/oauth/${provider}`, proof);
  assert.equal(start.status, 200, `link ${provider} should answer with the address: ${start.data.error}`);
  return finishOAuthFlow(jar, provider, user, start.data.url as string);
}

async function finishOAuthFlow(jar: Jar, provider: Provider, user: MockUser, authLocation: string) {
  nextMockUser = user;
  assert.ok(authLocation.startsWith(`${mockBase}/${provider}/authorize`));

  const providerRes = await fetch(authLocation, { redirect: "manual" });
  assert.equal(providerRes.status, 302);
  const callbackLocation = providerRes.headers.get("location")!;

  const cbRes = await fetch(callbackLocation, {
    headers: { Cookie: jar.header() },
    redirect: "manual",
  });
  jar.store(cbRes);
  return { status: cbRes.status, location: cbRes.headers.get("location") ?? "", callbackUrl: callbackLocation };
}

function fromBase32(text: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const out: number[] = [];
  let value = 0;
  let bits = 0;
  for (const ch of text.replace(/\s/g, "")) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

async function appCode(key: string, offset = 0) {
  const { hotp, timeStep } = await loadTotp();
  return hotp(fromBase32(key), timeStep() + offset);
}

before(async () => {
  mockServer = await startMockOAuthServer();
});

after(async () => {
  if (mockServer) {
    await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
  }
  const { default: sql } = await loadOwner();
  if (createdCitizenIds.length > 0) {
    await sql`delete from citizen_users where id in ${sql(createdCitizenIds)}`;
  }
  if (touchedEmails.length > 0) {
    const { emailIndex } = await import("../../src/server/security/crypto");
    const hashes = touchedEmails.map((e) => emailIndex(e));
    await sql`delete from citizen_signups where email_hash in ${sql(hashes)}`;
    await sql`delete from citizen_users where email_hash in ${sql(hashes)}`;
  }
  await sql.end({ timeout: 5 });
});

test("Google OAuth signup, returning login across email change, OAuth-only safety, and GDPR delete", async () => {
  const { default: sql } = await loadOwner();
  const { emailIndex, encryptText } = await import("../../src/server/security/crypto");

  const email = `oauth-g-${randomUUID().slice(0, 8)}@example.test`;
  const sub = `google-sub-${randomUUID()}`;
  touchedEmails.push(email);

  // Plant an unconfirmed password signup for the same email to prove OAuth signup clears it.
  const staleId = randomUUID();
  await sql`
    insert into citizen_signups (id, email_hash, email, password_hash, token_hash, expires_at)
    values (${staleId}, ${emailIndex(email)}, ${encryptText(email, `signup:${staleId}:email`)}, 'stale', ${randomUUID()}, now() + interval '1 hour')
  `;

  const jar = new Jar();
  const res = await runOAuthFlow(jar, "google", { id: sub, email, emailVerified: true }, "?next=%2Fprofile");
  assert.equal(res.status, 302);
  assert.ok(res.location.endsWith("/profile"), `expected /profile redirect, got ${res.location}`);
  assert.ok(jar.has("aici_citizen"), "citizen session cookie must be set");

  // DB checks: password_hash is null, stale signup deleted, no raw provider sub stored.
  const [userRow] = await sql<{ id: string; password_hash: string | null }[]>`
    select id, password_hash from citizen_users where email_hash = ${emailIndex(email)}
  `;
  assert.ok(userRow);
  assert.equal(userRow.password_hash, null);
  createdCitizenIds.push(userRow.id);

  const staleLeft = await sql`select id from citizen_signups where email_hash = ${emailIndex(email)}`;
  assert.equal(staleLeft.length, 0, "stale unconfirmed signup must be cleared on OAuth signup");

  const [identRow] = await sql<{ provider: string; provider_user_hash: string }[]>`
    select provider, provider_user_hash from citizen_identities where user_id = ${userRow.id}
  `;
  assert.equal(identRow.provider, "google");
  assert.match(identRow.provider_user_hash, /^[0-9a-f]{64}$/);
  assert.ok(!identRow.provider_user_hash.includes(sub));

  // Staff area stays completely closed to an OAuth citizen session.
  const staffRes = await fetch(`${BASE_URL}/dashboard`, { headers: { Cookie: jar.header() }, redirect: "manual" });
  assert.equal(staffRes.status, 307);

  // GDPR export reflects has_password: false and linked Google identity without leaking raw subject ID.
  const exportRes = await fetch(`${BASE_URL}/api/citizen/export`, { headers: { Cookie: jar.header() } });
  assert.equal(exportRes.status, 200);
  const dump = await exportRes.text();
  const parsed = JSON.parse(dump);
  assert.equal(parsed.account.has_password, false);
  assert.equal(parsed.account.linked_providers.length, 1);
  assert.equal(parsed.account.linked_providers[0].provider, "google");
  assert.ok(!dump.includes(sub));

  // Cannot unlink the only sign-in method (lockout guard).
  const unlinkBlocked = await postJson(jar, "/api/citizen/oauth/unlink", { provider: "google" });
  assert.equal(unlinkBlocked.status, 400);

  // Password login on an OAuth-only account returns generic 401 without crashing or leaking existence.
  const pwLogin = await postJson(new Jar(), "/api/citizen/login", { email, password: "wrong-password-123!" });
  assert.equal(pwLogin.status, 401);

  // 2FA setup on an OAuth-only account returns clear 400 instead of crashing.
  const tfSetup = await postJson(jar, "/api/citizen/2fa/setup", { password: "anything" });
  assert.equal(tfSetup.status, 400);

  // Returning Google login still matches by immutable subject even if provider email changed/hidden.
  const secondJar = new Jar();
  const relogin = await runOAuthFlow(secondJar, "google", { id: sub, email: null, emailVerified: false });
  assert.equal(relogin.status, 302);
  assert.ok(secondJar.has("aici_citizen"));

  // OAuth-only GDPR account deletion requires matching email + STERGE.
  assert.equal((await postJson(jar, "/api/citizen/delete", { email: "other@example.test", confirm: "STERGE" })).status, 401);
  assert.equal((await postJson(jar, "/api/citizen/delete", { email, confirm: "STERGE" })).status, 200);
  const remaining = await sql`select id from citizen_users where id = ${userRow.id}`;
  assert.equal(remaining.length, 0);
});

test("OAuth conflict isolation: OAuth-only does not auto-merge across providers, profile linking and unlink work, cross-user hijack blocked", async () => {
  const emailA = `oauth-a-${randomUUID().slice(0, 8)}@example.test`;
  const emailB = `oauth-b-${randomUUID().slice(0, 8)}@example.test`;
  touchedEmails.push(emailA, emailB);

  const googleSubA = `g-${randomUUID()}`;
  const githubIdA = String(Math.floor(Math.random() * 900_000) + 100_000);
  const fbIdB = `fb-${randomUUID()}`;

  // User A creates an account with Google.
  const jarA = new Jar();
  const signupA = await runOAuthFlow(jarA, "google", { id: googleSubA, email: emailA, emailVerified: true });
  assert.equal(signupA.status, 302);
  assert.ok(jarA.has("aici_citizen"));

  // Clicking GitHub with the same verified email from a fresh browser must NOT auto-merge.
  const conflictJar = new Jar();
  const conflict = await runOAuthFlow(conflictJar, "github", { id: githubIdA, email: emailA, emailVerified: true });
  assert.equal(conflict.status, 302);
  assert.ok(conflict.location.includes("oauth_error=other_provider_exists"), conflict.location);
  assert.ok(!conflictJar.has("aici_citizen"), "no session may open on cross-provider conflict");

  // User A links GitHub explicitly from /profile while signed in.
  const linkA = await runLinkFlow(jarA, "github", { id: githubIdA, email: emailA, emailVerified: true });
  assert.equal(linkA.status, 302);
  assert.ok(linkA.location.includes("oauth_linked=github"), linkA.location);

  // User A can now sign in with GitHub and unlink Google (because GitHub remains).
  const ghJar = new Jar();
  const ghLogin = await runOAuthFlow(ghJar, "github", { id: githubIdA, email: emailA, emailVerified: true });
  assert.equal(ghLogin.status, 302);
  assert.ok(ghJar.has("aici_citizen"));
  assert.equal((await postJson(ghJar, "/api/citizen/oauth/unlink", { provider: "google" })).status, 200);
  // Now GitHub is the last method, so unlinking GitHub must be refused.
  assert.equal((await postJson(ghJar, "/api/citizen/oauth/unlink", { provider: "github" })).status, 400);

  // User B signs up with Facebook, then tries to steal User A's linked GitHub identity.
  const jarB = new Jar();
  await runOAuthFlow(jarB, "facebook", { id: fbIdB, email: emailB, emailVerified: true });
  assert.ok(jarB.has("aici_citizen"));
  const steal = await runLinkFlow(jarB, "github", { id: githubIdA, email: emailB, emailVerified: true });
  assert.equal(steal.status, 302);
  assert.ok(steal.location.includes("oauth_error=linked_to_other"), steal.location);
});

test("Password-account conflict requires password + 2FA confirmation to link, and social login never bypasses 2FA", async () => {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const { emailIndex, encryptText } = await import("../../src/server/security/crypto");

  const userId = randomUUID();
  const email = `oauth-pw-${userId.slice(0, 8)}@example.test`;
  const password = "ParolaSigura!2026#Test";
  const fbId = `fb-pw-${randomUUID()}`;
  createdCitizenIds.push(userId);
  touchedEmails.push(email);

  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values (${userId}, ${emailIndex(email)}, ${encryptText(email, `citizen:${userId}:email`)}, ${await hashPassword(password)})
  `;

  // Sign in normally and turn on TOTP 2FA on this citizen account.
  const desk = new Jar();
  assert.equal((await postJson(desk, "/api/citizen/login", { email, password })).status, 200);
  const setup = await postJson(desk, "/api/citizen/2fa/setup", { password });
  assert.equal(setup.status, 200);
  const totpKey = setup.data.key as string;
  assert.equal((await postJson(desk, "/api/citizen/2fa/confirm", { code: await appCode(totpKey, -1) })).status, 200);

  // Clicking Facebook with the same email must NOT sign in — it redirects to /sign-in/link with a cookie.
  const browser = new Jar();
  const conflict = await runOAuthFlow(browser, "facebook", { id: fbId, email, emailVerified: true });
  assert.equal(conflict.status, 302);
  assert.ok(conflict.location.endsWith("/sign-in/link"), conflict.location);
  assert.ok(browser.has("aici_oauth_link") && !browser.has("aici_citizen"));

  // Wrong password is rejected and does NOT reveal 2FA status.
  const wrongPw = await postJson(browser, "/api/citizen/oauth/link", { password: "WrongPassword!99" });
  assert.equal(wrongPw.status, 401);
  assert.equal(wrongPw.data.needCode, undefined);

  // Right password asks for 2FA code before linking.
  const needCode = await postJson(browser, "/api/citizen/oauth/link", { password });
  assert.equal(needCode.status, 200);
  assert.equal(needCode.data.needCode, true);
  assert.ok(!browser.has("aici_citizen"));

  // Wrong 2FA code fails.
  const wrongCode = await postJson(browser, "/api/citizen/oauth/link", { password, code: "000000" });
  assert.equal(wrongCode.status, 401);

  // Right password + valid TOTP completes the link and opens the session.
  const linked = await postJson(browser, "/api/citizen/oauth/link", { password, code: await appCode(totpKey, 0) });
  assert.equal(linked.status, 200);
  assert.equal(linked.data.next, "/");
  assert.ok(browser.has("aici_citizen") && !browser.has("aici_oauth_link"));

  // Subsequent Facebook login from a brand-new browser STILL enforces Aici's 2FA!
  const fresh = new Jar();
  const social2fa = await runOAuthFlow(fresh, "facebook", { id: fbId, email, emailVerified: true });
  assert.equal(social2fa.status, 302);
  assert.ok(social2fa.location.includes("/sign-in?step=code"), social2fa.location);
  assert.ok(fresh.has("aici_2fa_citizen") && !fresh.has("aici_citizen"));

  const finished = await postJson(fresh, "/api/citizen/login/code", { code: await appCode(totpKey, 1), next: "/profile" });
  assert.equal(finished.status, 200);
  assert.equal(finished.data.next, "/profile");
  assert.ok(fresh.has("aici_citizen") && !fresh.has("aici_2fa_citizen"));

  // Audit log records every OAuth event without storing citizen IP addresses.
  const logs = await sql<{ action: string; status: string; ip: string | null }[]>`
    select action, status, ip from staff_audit_log
    where target_type = 'citizen_user' and target_id = ${userId} order by id
  `;
  const actions = logs.map((r) => `${r.action}:${r.status}`);
  for (const expected of [
    "citizen.oauth_link_required:success",
    "citizen.oauth_link:failure",
    "citizen.oauth_link:success",
    "citizen.oauth_login_first_factor:success",
  ]) {
    assert.ok(actions.includes(expected), `missing audit event ${expected}`);
  }
  assert.ok(logs.every((r) => r.ip === null), "citizen OAuth audit entries must never log IP");
});

test("OAuth protocol attacks (login CSRF, state replay, provider mix-up, unverified email, cancel) fail closed", async () => {
  // 1. Login CSRF: callback URL initiated by Victim A cannot be completed from Attacker B's browser.
  const victim = new Jar();
  nextMockUser = { id: `csrf-${randomUUID()}`, email: `csrf-${randomUUID().slice(0, 6)}@example.test`, emailVerified: true };
  const start = await fetch(`${BASE_URL}/api/citizen/oauth/google`, { redirect: "manual" });
  victim.store(start);
  const authRes = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const cbUrl = authRes.headers.get("location")!;

  const attacker = new Jar();
  const csrfRes = await fetch(cbUrl, { headers: { Cookie: attacker.header() }, redirect: "manual" });
  assert.equal(csrfRes.status, 302);
  assert.ok(csrfRes.headers.get("location")?.includes("oauth_error=state_invalid"));

  // 2. Provider mix-up: Google state/cookie sent to Facebook callback is rejected.
  const mixupUrl = cbUrl.replace("/oauth/google/callback", "/oauth/facebook/callback");
  const mixupRes = await fetch(mixupUrl, { headers: { Cookie: victim.header() }, redirect: "manual" });
  assert.equal(mixupRes.status, 302);
  assert.ok(mixupRes.headers.get("location")?.includes("oauth_error=state_invalid"));

  // 3. State replay: using the same callback URL a second time fails.
  const replayJar = new Jar();
  const okEmail = `replay-${randomUUID().slice(0, 8)}@example.test`;
  touchedEmails.push(okEmail);
  const first = await runOAuthFlow(replayJar, "google", { id: `rep-${randomUUID()}`, email: okEmail, emailVerified: true });
  assert.equal(first.status, 302);
  assert.ok(replayJar.has("aici_citizen"));
  const second = await fetch(first.callbackUrl, { headers: { Cookie: replayJar.header() }, redirect: "manual" });
  assert.equal(second.status, 302);
  assert.ok(second.headers.get("location")?.includes("oauth_error=state_invalid"));

  // 4. Unverified GitHub email and phone-only Facebook account are both rejected cleanly.
  const unvGh = await runOAuthFlow(new Jar(), "github", {
    id: String(Math.floor(Math.random() * 900_000) + 100_000),
    email: "unverified@example.test",
    emailVerified: false,
  });
  assert.ok(unvGh.location.includes("oauth_error=unverified_email"));

  const phoneFb = await runOAuthFlow(new Jar(), "facebook", { id: `fb-phone-${randomUUID()}`, email: null });
  assert.ok(phoneFb.location.includes("oauth_error=unverified_email"));

  // 5. User cancel returns cancelled error cleanly.
  const cancelRes = await runOAuthFlow(new Jar(), "google", { id: "x", cancel: true });
  assert.ok(cancelRes.location.includes("oauth_error=cancelled"));
});

test("A borrowed session can't add a way to sign in, and a password reset removes the connected ones", async () => {
  const { default: sql } = await loadOwner();
  const { hashPassword } = await import("../../src/server/security/password");
  const { emailIndex, encryptText } = await import("../../src/server/security/crypto");
  const { createPasswordReset } = await import("../../src/features/citizens/accounts");

  const userId = randomUUID();
  const email = `oauth-steal-${userId.slice(0, 8)}@example.test`;
  const password = "ParolaSigura!2026#Test";
  createdCitizenIds.push(userId);
  touchedEmails.push(email);
  await sql`
    insert into citizen_users (id, email_hash, email, password_hash)
    values (${userId}, ${emailIndex(email)}, ${encryptText(email, `citizen:${userId}:email`)}, ${await hashPassword(password)})
  `;
  const linkedCount = async () =>
    (await sql`select 1 from citizen_identities where user_id = ${userId}`).length;

  const desk = new Jar();
  assert.equal((await postJson(desk, "/api/citizen/login", { email, password })).status, 200);

  // The old way in, a plain link, no longer starts anything.
  const byLink = await fetch(`${BASE_URL}/api/citizen/oauth/github?mode=link`, {
    headers: { Cookie: desk.header() },
    redirect: "manual",
  });
  assert.equal(byLink.headers.get("location"), `${ORIGIN}/profile#setari`);

  // Only the session, no password or a wrong one: refused, nothing connected.
  assert.equal((await postJson(desk, "/api/citizen/oauth/github", {})).status, 401);
  assert.equal((await postJson(desk, "/api/citizen/oauth/github", { password: "GresitaDeTot!1" })).status, 401);
  assert.equal(await linkedCount(), 0);

  // With the password it works, and that GitHub account can sign in.
  const github: MockUser = { id: String(Math.floor(Math.random() * 900_000) + 100_000), email: null };
  const linked = await runLinkFlow(desk, "github", github, { password });
  assert.ok(linked.location.includes("oauth_linked=github"), linked.location);
  assert.equal(await linkedCount(), 1);

  // After a reset from the email link neither the session nor the GitHub account opens it.
  const token = await createPasswordReset(userId);
  const newPassword = "AltaParolaSigura!2026#Test";
  const reset = await postJson(new Jar(), "/api/citizen/reset", { token, password: newPassword });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.data.disconnected, ["GitHub"], "the page has to say what was disconnected");
  assert.equal(await linkedCount(), 0);
  const again = await createPasswordReset(userId);
  assert.deepEqual((await postJson(new Jar(), "/api/citizen/reset", { token: again, password: newPassword })).data.disconnected, []);
  assert.equal((await postJson(desk, "/api/citizen/oauth/github", { password: newPassword })).status, 401);
  const thief = new Jar();
  await runOAuthFlow(thief, "github", github);
  assert.ok(!thief.has("aici_citizen"), "a login connected before the reset must not open the account");
});

test("Accounts without a password need a fresh sign in to connect or disconnect a provider or delete the account", async () => {
  const { default: sql } = await loadOwner();
  const { emailIndex } = await import("../../src/server/security/crypto");
  const email = `oauth-old-${randomUUID().slice(0, 8)}@example.test`;
  touchedEmails.push(email);

  const jar = new Jar();
  await runOAuthFlow(jar, "google", { id: `g-${randomUUID()}`, email, emailVerified: true });
  assert.ok(jar.has("aici_citizen"));

  // the same session, half an hour later
  await sql`
    update citizen_sessions set created_at = now() - interval '30 minutes'
    where user_id = (select id from citizen_users where email_hash = ${emailIndex(email)})
  `;
  assert.equal((await postJson(jar, "/api/citizen/oauth/github", {})).status, 401);
  assert.equal((await postJson(jar, "/api/citizen/oauth/unlink", { provider: "google" })).status, 401);
  assert.equal((await postJson(jar, "/api/citizen/delete", { email, confirm: "STERGE" })).status, 401);
  const left = await sql`select 1 from citizen_users where email_hash = ${emailIndex(email)}`;
  assert.equal(left.length, 1, "the account must still be there");
});
