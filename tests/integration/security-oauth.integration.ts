import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { TransactionSql } from "postgres";
import { BASE_URL, PASSWORD, call, loadCrypto, loadOwner, newCitizen, newCitizenSession, testIp } from "./security-helpers";

// Attacks on the social sign in that oauth.integration.ts doesn't try, because there the
// attacker's browser has no cookie at all. Here it has a valid one of its own.
const mockBase = process.env.OAUTH_TEST_BASE_URL ?? "http://127.0.0.1:3099";
type GoogleUser = { sub: string; email?: string; email_verified?: boolean };
let googleUser: GoogleUser = { sub: "unset" };
// who a code belongs to, when two people or two tabs come back at the same time
const byCode = new Map<string, GoogleUser>();
let provider: Server;

before(async () => {
  // A provider that says yes to every code, so only the app's own checks can stop an attack.
  provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const token = req.headers.authorization?.replace("Bearer ", "") ?? "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        req.url?.endsWith("/token")
          ? { access_token: new URLSearchParams(body).get("code") }
          : (byCode.get(token) ?? googleUser)
      )
    );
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
async function begin(query = "", cookie = "", user?: GoogleUser) {
  const res = await call(`/api/citizen/oauth/google${query}`, { cookie, ip: testIp() });
  assert.equal(res.status, 302);
  const state = new URL(res.location).searchParams.get("state")!;
  const code = randomUUID();
  if (user) byCode.set(code, user);
  return { cookie: cookiesOf(res.headers), state, callback: `/api/citizen/oauth/google/callback?code=${code}&state=${state}` };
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
  // the victim's own sign in still works, so its cookie must not be cleared by the refusal
  assert.ok(!res.headers.getSetCookie().some((c) => c.includes("aici_oauth_state")), "the cookie was cleared");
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

// Runs the return from the provider while another request has already written its rows but is not
// finished: the callback can't see them yet, which is the worst moment there is. The other request
// finishes as soon as the callback waits for it, or has answered without waiting.
async function finishDuring(write: (tx: TransactionSql) => Promise<unknown>, flow: { callback: string; cookie: string }, cookie = "") {
  const { default: sql } = await loadOwner();
  let answer!: ReturnType<typeof finish>;
  await sql.begin(async (tx) => {
    await write(tx);
    let answered = false;
    answer = finish(flow.callback, `${flow.cookie}; ${cookie}`).finally(() => (answered = true));
    for (let i = 0; i < 100 && !answered; i++) {
      const [waiting] = await sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      if (waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
  return answer;
}

async function identityHash(user: GoogleUser) {
  const { providerIndex } = await loadCrypto();
  return providerIndex("google", user.sub);
}

test("returns that nobody started write no audit row, and made up ones stop at a limit", async () => {
  const { default: sql } = await loadOwner();
  const rows = async () =>
    (await sql`select count(*)::int as n from staff_audit_log where details->>'reason' = 'state_invalid'`)[0].n;
  const junk = async (path: string, cookie: string) => {
    const ip = testIp();
    for (let i = 0; i < 100; i++) {
      const res = await call(path, { ip, cookie });
      assert.ok(res.location.includes("/sign-in?oauth_error=state_invalid"), `${res.status} ${res.location}`);
    }
  };
  const start = await rows();
  await junk("/api/citizen/oauth/google/callback?state=x", "");
  assert.equal(await rows(), start, "no cookie: nobody started a sign in in this browser");

  const fake = () => randomBytes(32).toString("base64url");
  await junk(`/api/citizen/oauth/google/callback?state=${fake()}`, `__Host-aici_oauth_state=${fake()}`);
  assert.equal((await rows()) - start, 60, "a made up cookie counts like a start, 60 in 15 minutes for one address");
});

test("two tabs: the older one is refused, the newer one still signs in", async () => {
  googleUser = newUser();
  const first = await begin();
  const second = await begin("", first.cookie);
  const older = await finish(first.callback, second.cookie);
  assert.ok(older.location.includes("oauth_error=state_invalid"), older.location);
  assert.ok(!older.headers.getSetCookie().some((c) => c.includes("aici_oauth_state")), "the cookie of the newer tab was cleared");
  assert.ok(signedIn((await finish(second.callback, second.cookie)).headers));
});

test("too many starts end on the sign in page with a message", async () => {
  const ip = testIp();
  for (let i = 0; i < 60; i++) assert.equal((await call("/api/citizen/oauth/google", { ip })).status, 302);
  const res = await call("/api/citizen/oauth/google", { ip });
  assert.equal(res.status, 302, res.text);
  assert.equal(new URL(res.location).pathname + new URL(res.location).search, "/sign-in?oauth_error=too_many&provider=google");
  assert.ok((await call("/sign-in?oauth_error=too_many&provider=google")).text.includes("Prea multe încercări"));
});

test("only access_denied counts as the person's own cancel", async () => {
  const { default: sql } = await loadOwner();
  for (const [error, expected] of [["access_denied", "cancelled"], ["server_error", "provider_error"], ["redirect_uri_mismatch", "provider_error"]]) {
    const flow = await begin();
    const res = await finish(`/api/citizen/oauth/google/callback?state=${flow.state}&error=${error}`, flow.cookie);
    assert.ok(res.location.includes(`oauth_error=${expected}`), `${error}: ${res.location}`);
    const [row] = await sql`select details from staff_audit_log where action = 'citizen.oauth_callback' order by id desc limit 1`;
    assert.equal(row.details.reason, expected);
  }
});

test("a start on another address of the site moves to APP_URL first, and nowhere else", async () => {
  const { default: sql } = await loadOwner();
  // fetch() always sends the real Host, so this one goes through node:http
  const start = (path: string) =>
    new Promise<{ status?: number; location: string; cookies: string[] }>((resolve, reject) => {
      const { hostname, port } = new URL(BASE_URL);
      const req = request({ hostname, port, path, headers: { Host: "www.aici.example", "X-Forwarded-For": testIp() } }, (res) => {
        res.resume();
        resolve({ status: res.statusCode, location: res.headers.location ?? "", cookies: res.headers["set-cookie"] ?? [] });
      });
      req.on("error", reject);
      req.end();
    });
  const states = async () => (await sql`select count(*)::int as n from oauth_states`)[0].n;

  const before = await states();
  const moved = await start("/api/citizen/oauth/google?next=%2Fprofile");
  assert.equal(moved.status, 302);
  assert.equal(moved.location, `${new URL(BASE_URL).origin}/api/citizen/oauth/google?moved=1&next=%2Fprofile`);
  assert.deepEqual(moved.cookies, [], "a cookie here would stay on the wrong address");
  assert.equal(await states(), before, "nothing is started before the move");

  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example/"]) {
    const res = await start(`/api/citizen/oauth/google?next=${encodeURIComponent(next)}`);
    assert.equal(res.location, `${new URL(BASE_URL).origin}/api/citizen/oauth/google?moved=1&next=%2F`, next);
  }

  // an APP_URL that forwards to another address brings people back here, once is enough
  const again = await start("/api/citizen/oauth/google?moved=1&next=%2Fprofile");
  assert.ok(again.location.startsWith(`${mockBase}/google/authorize`), again.location);
  assert.equal(await states(), before + 1);

  // connecting from the profile can't be moved, the password was typed on the other address
  const citizen = await newCitizen(PASSWORD);
  const { cookie } = await newCitizenSession(citizen.id);
  const linked = await new Promise<{ status?: number; text: string }>((resolve, reject) => {
    const { hostname, port } = new URL(BASE_URL);
    const headers = { Host: "www.aici.example", Origin: "https://www.aici.example", Cookie: cookie, "Content-Type": "application/json" };
    const req = request({ method: "POST", hostname, port, path: "/api/citizen/oauth/google", headers }, async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, text });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ password: PASSWORD }));
  });
  assert.equal(linked.status, 400, linked.text);
  assert.ok(linked.text.includes(new URL(BASE_URL).host), linked.text);
  assert.equal(await states(), before + 1);
});

test("one person finishing twice at the same moment gets one account and is signed in", async () => {
  const { default: sql } = await loadOwner();
  const { emailIndex, encryptText } = await loadCrypto();
  // the other tab, or the other device, has made the account a moment before
  const otherTab = (id: string, user: GoogleUser) => async (tx: TransactionSql) => {
    await tx`
      insert into citizen_users (id, email_hash, email)
      values (${id}, ${emailIndex(user.email!)}, ${encryptText(user.email!, `citizen:${id}:email`)})
    `;
    await tx`insert into citizen_identities (user_id, provider, provider_user_hash) values (${id}, 'google', ${await identityHash(user)})`;
  };

  for (const changedEmail of [false, true]) {
    const id = randomUUID();
    const user = newUser();
    const now = changedEmail ? { ...user, email: `new-${user.email}` } : user;
    const res = await finishDuring(otherTab(id, user), await begin("", "", now));
    assert.equal(res.status, 302, res.text);
    assert.ok(signedIn(res.headers), `changed email ${changedEmail}: ${res.location}`);
    assert.equal((await sql`select id from citizen_sessions where user_id = ${id}`).length, 1);
    if (changedEmail) {
      assert.equal((await sql`select id from citizen_users where email_hash = ${emailIndex(now.email!)}`).length, 0, "an empty second account stayed behind");
    }
  }
});

test("one social account connected to two Aici accounts at the same moment goes to the first", async () => {
  const { default: sql } = await loadOwner();
  const first = await newCitizen(PASSWORD);
  const second = await newCitizen(PASSWORD);
  const { cookie } = await newCitizenSession(second.id);
  googleUser = newUser();
  const hash = await identityHash(googleUser);

  const res = await finishDuring(
    (tx) => tx`insert into citizen_identities (user_id, provider, provider_user_hash) values (${first.id}, 'google', ${hash})`,
    await beginLink(cookie),
    cookie
  );
  assert.ok(res.location.includes("/profile?oauth_error=linked_to_other"), `${res.status} ${res.location}`);
  const owners = await sql`select user_id from citizen_identities where provider_user_hash = ${hash}`;
  assert.deepEqual(owners.map((o) => o.user_id), [first.id]);
});

test("an error in the middle of a social sign in ends on a page, not in JSON", async () => {
  const citizen = await newCitizen();
  googleUser = newUser();
  const hash = await identityHash(googleUser);
  const { default: sql } = await loadOwner();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${hash})`;

  // the account is deleted while its owner signs in
  const res = await finishDuring((tx) => tx`delete from citizen_users where id = ${citizen.id}`, await begin());
  assert.equal(res.status, 302, res.text);
  assert.ok(res.location.includes("/sign-in?oauth_error=provider_error"), res.location);
  assert.ok(!signedIn(res.headers));
});

test("a session opened while the password is reset does not outlive the reset", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  googleUser = newUser();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;

  // what redeemPasswordReset does, stopped just before it is finished
  const res = await finishDuring(async (tx) => {
    await tx`update citizen_users set password_hash = 'new' where id = ${citizen.id}`;
    await tx`delete from citizen_sessions where user_id = ${citizen.id}`;
    await tx`delete from citizen_identities where user_id = ${citizen.id}`;
  }, await begin());
  assert.ok(!signedIn(res.headers), res.location);
  assert.ok(res.location.includes("/sign-in?oauth_error=state_invalid"), res.location);
  assert.equal((await sql`select id from citizen_sessions where user_id = ${citizen.id}`).length, 0);
});

test("disconnecting a social account signs the other devices out", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  const owner = await newCitizenSession(citizen.id);
  googleUser = newUser();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;
  const flow = await begin();
  const stranger = cookiesOf((await finish(flow.callback, flow.cookie)).headers);
  const open = async (cookie: string) => (await call("/api/citizen/export", { cookie })).status;
  assert.equal(await open(stranger), 200);

  assert.equal((await call("/api/citizen/oauth/unlink", { body: { provider: "google" }, cookie: owner.cookie })).status, 200);
  assert.equal(await open(stranger), 401, "whoever came in with that Google account is still inside");
  assert.equal(await open(owner.cookie), 200, "the owner stays signed in here");
});

test("the address of the social account is not stored, and an older one is in the export", async () => {
  const { default: sql } = await loadOwner();
  const { encryptText } = await loadCrypto();
  const exported = async (cookie: string) =>
    (await call("/api/citizen/export", { cookie })).data.account as { linked_providers: { provider: string; email: string | null }[] };

  const user = newUser();
  const flow = await begin("", "", user);
  const cookie = cookiesOf((await finish(flow.callback, flow.cookie)).headers);
  const [row] = await sql`select id, provider_email from citizen_identities where provider_user_hash = ${await identityHash(user)}`;
  assert.equal(row.provider_email, null);
  assert.deepEqual((await exported(cookie)).linked_providers.map((p) => p.email), [null]);

  // a row written before, by the older version of the app
  await sql`update citizen_identities set provider_email = ${encryptText("work@example.test", `identity:${row.id}:email`)} where id = ${row.id}`;
  assert.deepEqual((await exported(cookie)).linked_providers.map((p) => p.email), ["work@example.test"]);

  // the password step before linking keeps nothing either
  const owner = await newCitizen(PASSWORD);
  const conflict = await begin("", "", newUser({ email: owner.email }));
  assert.ok((await finish(conflict.callback, conflict.cookie)).location.endsWith("/sign-in/link"));
  const [pending] = await sql`select provider_email from oauth_pending_links where user_id = ${owner.id}`;
  assert.equal(pending.provider_email, null);
});
