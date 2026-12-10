// Chrome refuses __Host- cookies on http://localhost, so the prefix is only used in production.
// Kept apart from session.ts so the proxy can read it without pulling in the database.
export const SESSION_COOKIE =
  process.env.NODE_ENV === "production" ? "__Host-aici_session" : "aici_session";

// Citizens have their own cookie, so a staff session and a citizen one never mix.
export const CITIZEN_COOKIE =
  process.env.NODE_ENV === "production" ? "__Host-aici_citizen" : "aici_citizen";

// The 5 minutes between a right password and the code from the authenticator app, one cookie
// per kind of account so the two never mix either (features/two-factor/challenge.ts).
export function challengeCookie(kind: "citizen" | "staff") {
  return process.env.NODE_ENV === "production" ? `__Host-aici_2fa_${kind}` : `aici_2fa_${kind}`;
}

// Binds an OAuth redirect round-trip to the browser that started it (blocks login CSRF).
export const OAUTH_STATE_COOKIE =
  process.env.NODE_ENV === "production" ? "__Host-aici_oauth_state" : "aici_oauth_state";

// Short-lived (10 min) cookie while a user confirms their password to link a social login
// onto an existing email+password citizen account.
export const OAUTH_LINK_COOKIE =
  process.env.NODE_ENV === "production" ? "__Host-aici_oauth_link" : "aici_oauth_link";
