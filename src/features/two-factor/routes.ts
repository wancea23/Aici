import "server-only";
import { after } from "next/server";
import { z } from "zod";
import encodeQR from "qr";
import sql, { type Db } from "@/server/db/owner";
import { findCitizenById } from "@/features/citizens/accounts";
import { currentCitizen, endOtherCitizenSessions, openCitizenSession } from "@/features/citizens/session";
import { findStaffById } from "@/features/staff/accounts";
import { currentSession, endOtherStaffSessions, openSession } from "@/features/staff/session";
import { clearLoginChallenge, currentLoginChallenge, finishLoginChallenge } from "@/features/two-factor/challenge";
import {
  checkSecondFactor,
  confirmSetup,
  disableTwoFactor,
  startSetup,
  type AccountKind,
} from "@/features/two-factor/store";
import { clientInfo } from "@/server/http/request";
import { safeNext } from "@/server/http/redirect";
import { fail, json, tooMany } from "@/server/http/responses";
import { appUrl, canSendMail, sendMail, twoFactorMail } from "@/server/mail";
import { audit } from "@/server/security/audit";
import { sameOrigin } from "@/server/security/csrf";
import { verifyPassword } from "@/server/security/password";
import { clearLimit, release, reserve, rules } from "@/server/security/rate-limit";

// What the citizen and the staff routes for two-step sign in share. Each route file is one
// line that calls these with its kind of account, so the two can't drift apart.
//
// A right code is used up in the same transaction (tx) that does what it was typed for. If that
// fails, the code still works and nothing is half done. Every guess is counted before the
// transaction and every wrong one is logged after it, so a rollback never hides an attempt.

type Account = { id: string; email: string; passwordHash: string | null; twoFactor: boolean };

// Who is signed in, with the password hash for the checks below.
async function signedIn(kind: AccountKind): Promise<Account | null> {
  if (kind === "citizen") {
    const citizen = await currentCitizen();
    const account = citizen && (await findCitizenById(citizen.id));
    if (!citizen || !account) return null;
    return { id: citizen.id, email: citizen.email, passwordHash: account.password_hash, twoFactor: account.two_factor };
  }
  const session = await currentSession();
  // a forced password change comes first, like on every other staff page
  if (!session || session.user.forcePasswordReset) return null;
  const account = await findStaffById(session.user.id);
  if (!account) return null;
  return { id: account.id, email: account.email, passwordHash: account.password_hash, twoFactor: account.two_factor };
}

// Citizen events go in the log without the address or browser, staff ones with them.
function log(
  kind: AccountKind,
  req: Request,
  action: string,
  status: "success" | "failure",
  userId: string,
  details?: Record<string, unknown>,
  tx?: Db
) {
  if (kind === "citizen") {
    return audit({ action: `citizen.${action}`, status, targetType: "citizen_user", targetId: userId, details }, tx);
  }
  return audit(
    {
      // a wrong code at sign in may come from someone else, so like a wrong password it has no actor
      actorId: action === "login" && status === "failure" ? null : userId,
      action: `auth.${action}`,
      status,
      targetType: "staff_user",
      targetId: userId,
      client: clientInfo(req),
      details,
    },
    tx
  );
}

function notify(req: Request, kind: AccountKind, email: string, on: boolean) {
  const base = appUrl(req);
  if (!base || !canSendMail()) return;
  after(async () => {
    try {
      await sendMail(twoFactorMail(email, on, kind === "staff", base));
    } catch (err) {
      console.error("two-factor email failed", err);
    }
  });
}

// The QR code as one SVG path ("M x y h1 v1 h-1 z" per dark square). The page draws it with
// <path d=...>, so no HTML from the server is ever put into the page. The grid already has the
// light border of 4 squares that the QR standard asks for around the code.
function qrPath(text: string) {
  const grid = encodeQR(text, "raw", { ecc: "medium", border: 4 });
  let path = "";
  grid.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) path += `M${x} ${y}h1v1h-1z`;
    })
  );
  return { size: grid.length, path };
}

const passwordInput = z.object({ password: z.string().min(1).max(1024) });
const codeInput = z.object({ code: z.string().trim().min(1).max(32) });
const disableInput = passwordInput.merge(codeInput);
const loginInput = codeInput.extend({ next: z.string().max(512).optional() });

// Step 1 of turning it on. The password again, or someone at a borrowed browser could tie the
// account to their own phone and lock the owner out.
export async function setupRoute(req: Request, kind: AccountKind) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");
  const who = await signedIn(kind);
  if (!who) return fail(401, "Autentifică-te din nou.");

  if (!who.passwordHash) {
    return fail(400, "Setează mai întâi o parolă din „Ai uitat parola?” înainte de a activa verificarea în doi pași.");
  }

  const parsed = passwordInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Scrie parola.");

  const limitKey = `${kind}:${who.id}`;
  const limit = await reserve(rules.twoFactorManage, limitKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  if (!(await verifyPassword(who.passwordHash, parsed.data.password))) {
    await log(kind, req, "2fa_setup", "failure", who.id, { reason: "wrong_password" });
    return fail(401, "Parola nu este corectă.");
  }

  await release(rules.twoFactorManage, limitKey);
  const setup = await startSetup(kind, who.id, who.email);
  if (!setup) return fail(409, "Verificarea în doi pași este deja activă.");
  return json({ key: setup.key, uri: setup.uri, qr: qrPath(setup.uri) });
}

// Step 2: the first code from the app proves the phone has the secret. Answers with the
// backup codes, the only time they are ever shown.
export async function confirmRoute(req: Request, kind: AccountKind) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");
  const who = await signedIn(kind);
  if (!who) return fail(401, "Autentifică-te din nou.");
  // The answer with the codes can get lost on the way (a dropped connection), so say how to get others.
  if (who.twoFactor) {
    return fail(
      409,
      "Verificarea în doi pași este deja activă. Dacă nu ai văzut codurile de rezervă, dezactiveaz-o și activeaz-o din nou ca să primești altele."
    );
  }

  const parsed = codeInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Scrie codul din aplicație.");

  const limitKey = `${kind}:${who.id}`;
  const limit = await reserve(rules.twoFactorManage, limitKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  const codes = await sql.begin(async (tx) => {
    const fresh = await confirmSetup(kind, who.id, parsed.data.code.replace(/\s/g, ""), tx);
    if (!fresh) return null;
    await (kind === "citizen" ? endOtherCitizenSessions(who.id, tx) : endOtherStaffSessions(who.id, tx));
    await clearLimit(rules.twoFactorManage, limitKey, tx);
    await log(kind, req, "2fa_enable", "success", who.id, undefined, tx);
    return fresh;
  });
  if (!codes) {
    await log(kind, req, "2fa_enable", "failure", who.id, { reason: "wrong_code" });
    return fail(400, "Codul nu se potrivește. Scrie codul nou din aplicație și verifică ora telefonului.");
  }

  notify(req, kind, who.email, true);
  return json({ codes });
}

// Turning it off asks for both the password and a code (or a backup code).
export async function disableRoute(req: Request, kind: AccountKind) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");
  const who = await signedIn(kind);
  if (!who) return fail(401, "Autentifică-te din nou.");

  if (!who.passwordHash) {
    return fail(400, "Setează mai întâi o parolă din „Ai uitat parola?” înainte de a dezactiva verificarea în doi pași.");
  }
  // also after a lost answer: without this the second try would say that the code is wrong
  if (!who.twoFactor) return fail(409, "Verificarea în doi pași este deja oprită.");

  const parsed = disableInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Scrie parola și codul din aplicație.");

  const limitKey = `${kind}:${who.id}`;
  const limit = await reserve(rules.twoFactorManage, limitKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  const passwordOk = await verifyPassword(who.passwordHash, parsed.data.password);
  const done =
    passwordOk &&
    (await sql.begin(async (tx) => {
      if (!(await checkSecondFactor(kind, who.id, parsed.data.code, tx))) return false;
      await disableTwoFactor(kind, who.id, tx);
      await clearLimit(rules.twoFactorManage, limitKey, tx);
      await log(kind, req, "2fa_disable", "success", who.id, undefined, tx);
      return true;
    }));
  if (!done) {
    await log(kind, req, "2fa_disable", "failure", who.id, { reason: passwordOk ? "wrong_code" : "wrong_password" });
    return fail(401, "Parola sau codul nu este corect.");
  }

  notify(req, kind, who.email, false);
  return json({ done: true });
}

// Thrown to undo the transaction below: returning would save what it did so far.
const STEP_IS_OVER = new Error("the step between password and code is over");

// The second step of signing in, after the login route answered { twoFactor: true }.
export async function loginCodeRoute(req: Request, kind: AccountKind) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const parsed = loginInput.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Scrie codul din aplicație.");

  const restart = () => fail(401, "Au trecut mai mult de 5 minute. Scrie din nou parola.", { restart: true });
  const challenge = await currentLoginChallenge(kind);
  if (!challenge) return restart();

  const limitKey = `${kind}:${challenge.userId}`;
  const limit = await reserve(rules.twoFactorLogin, limitKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  // A step that ended while the code was on its way signs nobody in, so the code isn't used up
  // and the tries stay counted.
  const result = await sql
    .begin(async (tx) => {
      const used = await checkSecondFactor(kind, challenge.userId, parsed.data.code, tx);
      if (!used) return "wrong code";
      await clearLimit(rules.twoFactorLogin, limitKey, tx);
      if (!(await finishLoginChallenge(kind, challenge.id, tx))) throw STEP_IS_OVER;

      // The account could have been turned off by an admin during these 5 minutes.
      const staff = kind === "staff" ? await findStaffById(challenge.userId, tx) : null;
      if (kind === "staff" && !staff?.is_active) throw STEP_IS_OVER;

      await log(kind, req, "login", "success", challenge.userId, { second_factor: used }, tx);
      const giveCookie = await (kind === "citizen"
        ? openCitizenSession(challenge.userId, tx)
        : openSession(challenge.userId, clientInfo(req), tx));
      return { giveCookie, mustChangePassword: staff?.force_password_reset ?? false };
    })
    .catch((err) => {
      if (err !== STEP_IS_OVER) throw err;
      return "restart" as const;
    });
  if (result === "wrong code") {
    await log(kind, req, "login", "failure", challenge.userId, { reason: "wrong_code" });
    return fail(401, "Cod greșit sau deja folosit. Așteaptă codul următor din aplicație.");
  }
  // Cookies only now, after the commit: until then the same step can be tried again.
  await clearLoginChallenge(kind);
  if (result === "restart") return restart();
  await result.giveCookie();
  if (result.mustChangePassword) return json({ next: "/account/password" });
  return json({ next: safeNext(parsed.data.next, kind === "citizen" ? "/" : "/dashboard") });
}
