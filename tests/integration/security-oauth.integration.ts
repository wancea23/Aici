import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { TransactionSql } from "postgres";
import { BASE_URL, PASSWORD, call, loadCrypto, loadOwner, newCitizen, newCitizenSession, refusing, testIp } from "./security-helpers";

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

// A social sign in with the email of an account that has a password: stops at the password step.
async function toPasswordStep(citizen: { email: string }) {
  const flow = await begin("", "", newUser({ email: citizen.email }));
  const res = await finish(flow.callback, flow.cookie);
  assert.ok(res.location.endsWith("/sign-in/link"), res.location);
  return res.headers;
}
const confirm = (cookie: string, password: string) => call("/api/citizen/oauth/link", { body: { password }, cookie });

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
    const headers = await toPasswordStep(victim);
    const line = headers.getSetCookie().find((c) => c.includes("aici_oauth_link=")) ?? "";
    assert.match(line, /^__Host-/);
    for (const flag of [/httponly/i, /secure/i, /samesite=lax/i]) assert.match(line, flag);
    return cookiesOf(headers);
  };

  const late = await conflict();
  await sql`update oauth_pending_links set expires_at = now() - interval '1 second' where user_id = ${victim.id}`;
  assert.equal((await confirm(late, PASSWORD)).status, 401, "expired, even with the right password");

  const cookie = await conflict();
  for (let i = 1; i <= 3; i++) assert.equal((await confirm(cookie, "gresita")).status, 401, `try ${i}`);
  assert.equal((await confirm(cookie, PASSWORD)).status, 429, "the 4th try has to wait");
});

// Looks who waits for a row that somebody else holds, until enough do or done() says stop.
async function waiting(count: number, done = () => false) {
  const { default: sql } = await loadOwner();
  for (let i = 0; i < 200 && !done(); i++) {
    const rows = await sql<{ pid: number }[]>`
      select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
    `;
    if (rows.length >= count) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return [];
}

// Sends a request while another one has already written its rows but is not finished: the request
// can't see them yet, which is the worst moment there is. As soon as it waits for the other one, or
// has answered without waiting, the other one does its last step and is finished.
async function answerDuring(
  write: (tx: TransactionSql) => Promise<unknown>,
  send: () => ReturnType<typeof call>,
  last: (tx: TransactionSql) => Promise<unknown> = async () => {}
) {
  const { default: sql } = await loadOwner();
  let answer!: ReturnType<typeof call>;
  await sql.begin(async (tx) => {
    await write(tx);
    let answered = false;
    answer = send().finally(() => (answered = true));
    await waiting(1, () => answered);
    await last(tx);
  });
  return answer;
}
const finishDuring = (write: (tx: TransactionSql) => Promise<unknown>, flow: { callback: string; cookie: string }, cookie = "") =>
  answerDuring(write, () => finish(flow.callback, `${flow.cookie}; ${cookie}`));

// What redeemPasswordReset does, up to its last step.
const resetPassword = (id: string) => async (tx: TransactionSql) => {
  await tx`update citizen_users set password_hash = 'new' where id = ${id}`;
  await tx`delete from citizen_sessions where user_id = ${id}`;
  await tx`delete from citizen_identities where user_id = ${id}`;
  await tx`delete from login_challenges where user_id = ${id}`;
};

// Everything that gets somebody into the account.
async function openDoors(id: string) {
  const { default: sql } = await loadOwner();
  const rows = await sql`
    select 'session' as what from citizen_sessions where user_id = ${id}
    union all select 'code step' from login_challenges where user_id = ${id}
  `;
  return rows.map((row) => row.what);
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

test("finishing twice at the same moment does not skip two-step sign in", async () => {
  const { default: sql } = await loadOwner();
  const { emailIndex, encryptText } = await loadCrypto();
  const id = randomUUID();
  const user = newUser();
  const hash = await identityHash(user);
  const res = await finishDuring(async (tx) => {
    await tx`
      insert into citizen_users (id, email_hash, email, totp_enabled_at)
      values (${id}, ${emailIndex(user.email!)}, ${encryptText(user.email!, `citizen:${id}:email`)}, now())
    `;
    await tx`insert into citizen_identities (user_id, provider, provider_user_hash) values (${id}, 'google', ${hash})`;
  }, await begin("", "", user));
  assert.ok(res.location.includes("/sign-in?step=code"), res.location);
  assert.ok(!signedIn(res.headers));
  assert.equal((await sql`select id from citizen_sessions where user_id = ${id}`).length, 0);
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

test("an error in the middle of a social sign in ends on a page, not in JSON, and opens nothing", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  googleUser = newUser();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;

  // the sign in waits for a reset, and its connection to the database breaks right there
  const flow = await begin();
  const res = await answerDuring(resetPassword(citizen.id), () => finish(flow.callback, flow.cookie), async () => {
    for (const { pid } of await waiting(1)) await sql`select pg_terminate_backend(${pid})`;
  });
  assert.equal(res.status, 302, res.text);
  assert.ok(res.location.includes("/sign-in?oauth_error=provider_error"), res.location);
  assert.ok(!signedIn(res.headers), "the check never finished, so the browser must get no session");
  assert.equal((await sql`select id from citizen_sessions where user_id = ${citizen.id}`).length, 0);
});

test("an account deleted while its owner signs in opens no session", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen();
  googleUser = newUser();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;
  const res = await finishDuring((tx) => tx`delete from citizen_users where id = ${citizen.id}`, await begin());
  assert.equal(res.status, 302, res.text);
  assert.ok(res.location.includes("/sign-in?oauth_error="), res.location);
  assert.ok(!signedIn(res.headers));
});

test("a session or a step for the code opened while the password is reset does not outlive the reset", async () => {
  const { default: sql } = await loadOwner();
  for (const twoFactor of [false, true]) {
    const citizen = await newCitizen(PASSWORD);
    if (twoFactor) await sql`update citizen_users set totp_enabled_at = now() where id = ${citizen.id}`;
    googleUser = newUser();
    await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;

    const res = await finishDuring(resetPassword(citizen.id), await begin());
    assert.equal(cookiesOf(res.headers), "", res.location);
    assert.ok(res.location.includes("/sign-in?oauth_error=state_invalid"), res.location);
    assert.deepEqual(await openDoors(citizen.id), [], `two-step sign in ${twoFactor}`);
  }
});

test("two-step sign in turned on during a social sign in is asked for right away", async () => {
  const { default: sql } = await loadOwner();
  const turnOn = (id: string) => (tx: TransactionSql) => tx`update citizen_users set totp_enabled_at = now() where id = ${id}`;

  const citizen = await newCitizen(PASSWORD);
  googleUser = newUser();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;
  const res = await finishDuring(turnOn(citizen.id), await begin());
  assert.ok(res.location.includes("/sign-in?step=code"), res.location);
  assert.deepEqual(await openDoors(citizen.id), ["code step"]);

  // also after the password step, which had no code to ask for when it looked
  const other = await newCitizen(PASSWORD);
  const cookie = cookiesOf(await toPasswordStep(other));
  const answer = await answerDuring(turnOn(other.id), () => confirm(cookie, PASSWORD));
  assert.equal(answer.data.next, "/sign-in?step=code&next=%2F", answer.text);
  assert.deepEqual(await openDoors(other.id), ["code step"]);
});

test("a social account connected while the password is reset does not outlive the reset", async () => {
  const { default: sql } = await loadOwner();
  const connected = (id: string) => sql`select provider from citizen_identities where user_id = ${id}`;

  // from the profile, by somebody who has the old password and an open session
  const citizen = await newCitizen(PASSWORD);
  const { cookie } = await newCitizenSession(citizen.id);
  googleUser = newUser();
  const res = await finishDuring(resetPassword(citizen.id), await beginLink(cookie), cookie);
  assert.equal((await connected(citizen.id)).length, 0);
  assert.ok(res.location.includes("/sign-in?oauth_error=session_required"), res.location);

  // and with the old password at the password step
  const other = await newCitizen(PASSWORD);
  const step = cookiesOf(await toPasswordStep(other));
  const answer = await answerDuring(resetPassword(other.id), () => confirm(step, PASSWORD), (tx) =>
    tx`delete from oauth_pending_links where user_id = ${other.id}`);
  assert.equal((await connected(other.id)).length, 0);
  assert.deepEqual(await openDoors(other.id), []);
  assert.deepEqual([answer.status, answer.data.restart], [401, true], answer.text);
});

test("a connection started with the old password can't be finished after a reset", async () => {
  const { default: sql } = await loadOwner();
  const { createPasswordReset, findPasswordReset, redeemPasswordReset } = await import("../../src/features/citizens/accounts");
  const citizen = await newCitizen(PASSWORD);
  const { cookie } = await newCitizenSession(citizen.id);
  googleUser = newUser();
  const started = await beginLink(cookie);

  // a borrowed browser: the owner resets the password and signs in again in the same one
  const reset = await findPasswordReset(await createPasswordReset(citizen.id));
  assert.equal(await redeemPasswordReset(reset!, "hash-after-reset"), true);
  const again = await newCitizenSession(citizen.id);

  await finish(started.callback, `${started.cookie}; ${again.cookie}`);
  assert.equal((await sql`select 1 from citizen_identities where user_id = ${citizen.id}`).length, 0);
});

test("a reset right after the password step leaves no session of that step open", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  const cookie = cookiesOf(await toPasswordStep(citizen));
  let reset!: Promise<unknown>;
  await answerDuring(
    (tx) => tx`select id from oauth_pending_links where user_id = ${citizen.id} for update`,
    () => confirm(cookie, PASSWORD),
    async () => {
      // the connection is just being saved. The reset has to wait for it, then comes before the
      // session: all in one message, so nothing gets in between
      reset = sql.unsafe(`
        update citizen_users set password_hash = 'new' where id = '${citizen.id}';
        delete from citizen_sessions where user_id = '${citizen.id}';
        delete from citizen_identities where user_id = '${citizen.id}';
      `).execute();
      assert.equal((await waiting(2)).length, 2, "the reset waits for the connection that is being saved");
    }
  );
  await reset;
  assert.deepEqual(await openDoors(citizen.id), []);
  assert.equal((await sql`select id from citizen_identities where user_id = ${citizen.id}`).length, 0);
});

test("disconnecting a social account asks for the password and signs the other devices out", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  const owner = await newCitizenSession(citizen.id);
  googleUser = newUser();
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(googleUser)})`;
  const flow = await begin();
  const stranger = cookiesOf((await finish(flow.callback, flow.cookie)).headers);
  const open = async (cookie: string) => (await call("/api/citizen/export", { cookie })).status;
  assert.equal(await open(stranger), 200);

  // a borrowed session alone can't throw the owner out
  const unlink = (cookie: string, proof = {}) => call("/api/citizen/oauth/unlink", { body: { provider: "google", ...proof }, cookie });
  for (const proof of [{}, { password: "gresita" }]) assert.equal((await unlink(stranger, proof)).status, 401);
  assert.equal((await sql`select id from citizen_identities where user_id = ${citizen.id}`).length, 1);
  assert.equal(await open(owner.cookie), 200);

  // with two-step sign in the code too: the answer asks for it, and nothing is disconnected yet
  await sql`update citizen_users set totp_enabled_at = now() where id = ${citizen.id}`;
  assert.equal((await unlink(owner.cookie, { password: PASSWORD })).data.needCode, true);
  assert.equal((await sql`select id from citizen_identities where user_id = ${citizen.id}`).length, 1);
  const halfway = await begin();
  assert.ok((await finish(halfway.callback, halfway.cookie)).location.includes("step=code"));
  await sql`update citizen_users set totp_enabled_at = null where id = ${citizen.id}`;

  assert.equal((await unlink(owner.cookie, { password: PASSWORD })).status, 200);
  assert.deepEqual(await openDoors(citizen.id), ["session"], "only the one of the owner, and no step that waits for a code");
  assert.equal(await open(stranger), 401, "whoever came in with that Google account is still inside");
  assert.equal(await open(owner.cookie), 200, "the owner stays signed in here");
});

test("a disconnect that fails on the way changes nothing, and works the second time", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  const owner = await newCitizenSession(citizen.id);
  const stranger = await newCitizenSession(citizen.id);
  await sql`insert into citizen_identities (user_id, provider, provider_user_hash) values (${citizen.id}, 'google', ${await identityHash(newUser())})`;
  const unlink = () => call("/api/citizen/oauth/unlink", { body: { provider: "google", password: PASSWORD }, cookie: owner.cookie });

  await refusing("delete on citizen_sessions", `old.user_id = '${citizen.id}'`, async () => {
    assert.equal((await unlink()).status, 500);
  });
  assert.equal((await sql`select id from citizen_identities where user_id = ${citizen.id}`).length, 1, "disconnected, but the other devices stayed in");

  assert.equal((await unlink()).status, 200);
  assert.equal((await call("/api/citizen/export", { cookie: stranger.cookie })).status, 401);
});

test("an error while connecting from the profile is shown on the profile", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen(PASSWORD);
  const { cookie } = await newCitizenSession(citizen.id);
  googleUser = newUser();
  // what the browser does after the return: it goes where it is sent, with the same cookies
  const shown = async (flow: { callback: string; cookie: string }, error: string, text: string) => {
    const back = await finish(flow.callback, `${flow.cookie}; ${cookie}`);
    const page = await call(back.location.replace(BASE_URL, ""), { cookie });
    assert.equal(page.location, `/profile?oauth_error=${error}&provider=google#setari`, back.location);
    assert.ok((await call(page.location.split("#")[0], { cookie })).text.includes(text));
  };

  const late = await beginLink(cookie);
  await sql`update oauth_states set expires_at = now() - interval '1 second' where user_id = ${citizen.id}`;
  await shown(late, "state_invalid", "Sesiunea de conectare a expirat");

  const broken = await beginLink(cookie);
  await refusing("insert on citizen_identities", `new.user_id = '${citizen.id}'`, () =>
    shown(broken, "provider_error", "Nu am putut finaliza conectarea cu Google"));

  // without an error, or signed out, the sign in page does what it did before
  assert.equal((await call("/sign-in?next=%2Fmap", { cookie })).location, "/map");
  assert.equal((await call("/sign-in?oauth_error=state_invalid&provider=google")).status, 200);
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
