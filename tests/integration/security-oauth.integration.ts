import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { BASE_URL, PASSWORD, call, loadCrypto, loadOwner, newCitizen, newCitizenSession, testIp } from "./security-helpers";

// Attacks on the social sign in that oauth.integration.ts doesn't try, because there the
// attacker's browser has no cookie at all. Here it has a valid one of its own.
const mockBase = process.env.OAUTH_TEST_BASE_URL ?? "http://127.0.0.1:3099";
type GoogleUser = { sub: string; email?: string; email_verified?: boolean };
let googleUser: GoogleUser = { sub: "unset" };
let provider: Server;

before(async () => {
  // A provider that says yes to every code, so only the app's own checks can stop an attack.
  provider = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url?.endsWith("/token") ? { access_token: "t" } : googleUser));
  });
  await new Promise<void>((resolve, reject) => {
    provider.once("error", reject);
    provider.listen(Number(new URL(mockBase).port), "127.0.0.1", () => resolve());
  });
});

after(async () => {
  await new Promise((resolve) => provider.close(resolve));
  const { default: sql } = await loadOwner();
  await sql.end({ timeout: 5 });
});

const newUser = (over: Partial<GoogleUser> = {}): GoogleUser => {
  const sub = `sec-${randomUUID()}`;
  return { sub, email: `${sub}@example.test`, email_verified: true, ...over };
};
const cookiesOf = (headers: Headers) =>
  headers.getSetCookie().filter((c) => !/max-age=0/i.test(c)).map((c) => c.split(";")[0]).join("; ");
const signedIn = (headers: Headers) => cookiesOf(headers).includes("aici_citizen=");

// Starts at our site and stops where the browser comes back from the provider.
async function begin(query = "", cookie = "") {
  const res = await call(`/api/citizen/oauth/google${query}`, { cookie, ip: testIp() });
  assert.equal(res.status, 302);
  const state = new URL(res.location).searchParams.get("state")!;
  return { cookie: cookiesOf(res.headers), callback: `/api/citizen/oauth/google/callback?code=${randomUUID()}&state=${state}` };
}
const finish = (callback: string, cookie: string) => call(callback, { cookie });

// The same start from /profile, where the owner confirms with the password first.
async function beginLink(cookie: string) {
  const res = await call("/api/citizen/oauth/google", { body: { password: PASSWORD }, cookie, ip: testIp() });
  assert.equal(res.status, 200, res.text);
  const state = new URL(res.data.url as string).searchParams.get("state")!;
  return { cookie: cookiesOf(res.headers), callback: `/api/citizen/oauth/google/callback?code=${randomUUID()}&state=${state}` };
}

test("login CSRF: the attacker's callback link is refused in a browser with a sign in of its own", async () => {
  const attacker = await begin();
  const victim = await begin();
  googleUser = newUser();

  const res = await finish(attacker.callback, victim.cookie);
  assert.ok(res.location.includes("oauth_error=state_invalid"), res.location);
  assert.ok(!signedIn(res.headers), "the victim would now be signed in as the attacker");
  // the victim's own sign in still works
  assert.ok(signedIn((await finish(victim.callback, victim.cookie)).headers));
});

test("a state works once and for 10 minutes, even if the browser keeps its cookie", async () => {
  const { default: sql } = await loadOwner();
  googleUser = newUser();
  const flow = await begin();
  assert.ok(signedIn((await finish(flow.callback, flow.cookie)).headers));
  const again = await finish(flow.callback, flow.cookie);
  assert.ok(again.location.includes("oauth_error=state_invalid"), `second use: ${again.location}`);

  const late = await begin();
  const [row] = await sql`
    select id, code_verifier, round(extract(epoch from expires_at - created_at))::int as ttl from oauth_states order by created_at desc limit 1
  `;
  assert.equal(row.ttl, 600);
  assert.ok(row.code_verifier.startsWith("enc:v1:"), "the PKCE verifier is encrypted at rest");
  await sql`update oauth_states set expires_at = now() - interval '1 second' where id = ${row.id}`;
  const expired = await finish(late.callback, late.cookie);
  assert.ok(expired.location.includes("oauth_error=state_invalid"), `expired: ${expired.location}`);
});

test("an email Google has not confirmed creates no account and opens none", async () => {
  const { default: sql } = await loadOwner();
  const { emailIndex } = await loadCrypto();
  for (const email_verified of [false, undefined, "true" as unknown as boolean]) {
    googleUser = newUser({ email_verified });
    const flow = await begin();
    const res = await finish(flow.callback, flow.cookie);
    assert.ok(res.location.includes("oauth_error=unverified_email"), `${email_verified}: ${res.location}`);
    assert.equal((await sql`select id from citizen_users where email_hash = ${emailIndex(googleUser.email!)}`).length, 0);
  }

  // the address of somebody who has an account here
  const victim = await newCitizen(PASSWORD);
  googleUser = newUser({ email: victim.email, email_verified: false });
  const flow = await begin();
  const res = await finish(flow.callback, flow.cookie);
  assert.ok(res.location.includes("oauth_error=unverified_email") && !signedIn(res.headers), res.location);
});

test("a social account is linked only to the citizen who asked for it", async () => {
  const { default: sql } = await loadOwner();
  const asked = await newCitizen(PASSWORD);
  const other = await newCitizen(PASSWORD);
  const first = await newCitizenSession(asked.id);
  const second = await newCitizenSession(other.id);
  googleUser = newUser();

  // between the start and the return somebody else signed in on this computer
  const flow = await beginLink(first.cookie);
  const res = await finish(flow.callback, `${flow.cookie}; ${second.cookie}`);
  assert.ok(res.location.includes("oauth_error=session_required"), res.location);
  assert.equal((await sql`select id from citizen_identities where user_id in (${asked.id}, ${other.id})`).length, 0);

  // and without any session there is nothing to link to
  const alone = await beginLink(first.cookie);
  assert.ok((await finish(alone.callback, alone.cookie)).location.includes("oauth_error=session_required"));
});

test("the way back after a social sign in stays on this site", async () => {
  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example/"]) {
    googleUser = newUser();
    const flow = await begin(`?next=${encodeURIComponent(next)}`);
    const res = await finish(flow.callback, flow.cookie);
    assert.equal(new URL(res.location, BASE_URL).host, new URL(BASE_URL).host, `${next} -> ${res.location}`);
  }
});

test("the password step before linking runs out and slows down guesses", async () => {
  const { default: sql } = await loadOwner();
  const victim = await newCitizen(PASSWORD);
  const conflict = async () => {
    googleUser = newUser({ email: victim.email });
    const flow = await begin();
    const res = await finish(flow.callback, flow.cookie);
    assert.ok(res.location.endsWith("/sign-in/link"), res.location);
    const line = res.headers.getSetCookie().find((c) => c.includes("aici_oauth_link=")) ?? "";
    assert.match(line, /^__Host-/);
    for (const flag of [/httponly/i, /secure/i, /samesite=lax/i]) assert.match(line, flag);
    return cookiesOf(res.headers);
  };
  const confirm = (cookie: string, password: string) => call("/api/citizen/oauth/link", { body: { password }, cookie });

  const late = await conflict();
  await sql`update oauth_pending_links set expires_at = now() - interval '1 second' where user_id = ${victim.id}`;
  assert.equal((await confirm(late, PASSWORD)).status, 401, "expired, even with the right password");

  const cookie = await conflict();
  for (let i = 1; i <= 3; i++) assert.equal((await confirm(cookie, "gresita")).status, 401, `try ${i}`);
  assert.equal((await confirm(cookie, PASSWORD)).status, 429, "the 4th try has to wait");
});
