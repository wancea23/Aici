# CI/CD and automated testing

Every pull request and push to `main` runs automated quality, database, HTTP, and security gates on GitHub Actions. All third-party actions are pinned to full commit SHAs (updated weekly by Dependabot) and run with least-privilege permissions (`contents: read`, plus `security-events: write` only for CodeQL SARIF upload).

## Workflows

| Workflow | File | Triggers | What it checks |
| --- | --- | --- | --- |
| **CI — check** | `.github/workflows/ci.yml` | PR, push to `main` | `npm ci`, ESLint, `tsc --noEmit`, unit tests (`npm test`), `npm audit --omit=dev --audit-level=critical`, and full `next build`. |
| **CI — integration** | `.github/workflows/ci.yml` | PR, push to `main` | Spins up an ephemeral `postgis/postgis:16-3.4` container, initializes `db/init.sql`, runs `db/migrate.ts` twice (idempotency), runs PostGIS RLS & concurrency tests (`npm run test:db`), boots `next start`, runs live HTTP/API/upload/encryption tests (`npm run test:http`), the two-step sign in flow (`npm run test:2fa`), hybrid report rate-limit tests (`npm run test:rate-limit`), and citizen OAuth + account-conflict tests (`npm run test:oauth`), runs the security regression tests (`npm run test:security`), replays the attacks from the security audit (`npm run test:attacks`), and runs an **OWASP ZAP** passive baseline scan (`.github/zap-rules.tsv`). |
| **Security** | `.github/workflows/security.yml` | PR, push to `main`, weekly Mon 05:00 UTC, manual | **CodeQL** SAST for JavaScript/TypeScript and **Gitleaks** secret scanning over commit history. |
| **CD Smoke Check** | `.github/workflows/cd-smoke.yml` | Push to `main` (after 90s Vercel rollout), daily 07:00 UTC, manual | Checks against `https://aici-seven.vercel.app` (`npm run test:live`): public page status, security headers & per-request CSP nonces, the map and ALTCHA worker files, auth redirects, `/api/reports/nearby` DB health, ALTCHA challenge, and cross-origin CSRF 403. |

## Test suites and OWASP coverage

- **Unit tests (`npm test` — `tests/**/*.test.ts`):** Fast, in-memory, no database required. Covers crypto (A04), auth/CSRF/ALTCHA/CSP (A02/A07), incident error codes (A10), photo magic-byte validation, EXIF stripping & ONNX blur pipeline (A06), SHA-256 fingerprints & `Repr-Digest` (A08), validation & Moldova bounds (A05), map clustering/spots, deadlines, and civic score.
- **PostGIS & RLS tests (`npm run test:db` — `tests/integration/db-rls.integration.ts`):** Runs against a real PostGIS database. Automates the A01/A05/A08/A09 checks: `app_public` column-level & read-only lockdown, `reports` insert RLS rules (no forged `status`, `duplicate_of`, or `citizen_id`), tenant/staff isolation on `reports`, `report_photos`, and `report_events`, append-only triggers on `report_events` and `staff_audit_log`, `reports.cell` duplicate lookup, and atomic `hit()` rate limiting under burst concurrency. Refuses to run against `neon.tech` unless `ALLOW_NON_LOCAL_DB=true`.
- **HTTP & API security tests (`npm run test:http` — `tests/integration/http-security.integration.ts`):** Runs against a local production build (`next start`). Verifies hardened headers, unique CSP nonces, no `X-Powered-By`, the map and ALTCHA worker files (they come from inside npm packages, so an update can move them), `X-Robots-Tag: noindex` on the API and not on the pages, a description and a picture on each page for search engines and shared links, unauthenticated 307/401 guards, CSRF 403 on `POST /api/reports`, fake-image and out-of-Moldova 400 rejections, end-to-end encrypted report upload (`enc:v1:` at rest, rounded `geom`), `Repr-Digest` download verification, and fail-closed 500 on tampered photo fingerprints.
- **Two-step sign in tests (`npm run test:2fa` — `tests/integration/two-factor.integration.ts`):** Runs against the same local production build. Walks the whole 2FA flow for a citizen and a staff account like a browser (cookies, Origin header): setup needs the password, the TOTP secret is encrypted at rest, the first code turns it on and returns 10 backup codes stored only as hashes, other sessions are signed out, the password alone then opens only a 5 minute challenge (no session), a challenge from another browser or the other account type is refused, an app code and a backup code each work once, wrong codes back off per account (429) even after a fresh right password, a staff account deactivated mid-login gets no session, an admin can reset a colleague's 2FA, and every step lands in the audit log (citizen entries without IP). The TOTP math itself is checked against the RFC 4226/6238 test vectors in `tests/security/two-factor.test.ts`.
- **Hybrid report rate-limit tests (`npm run test:rate-limit` — `tests/integration/report-rate-limit.integration.ts`):** Runs against the same local production build. Verifies 10 free anonymous reports per IP, ALTCHA challenge enforcement on the 11th without draining the shared IP counter, real live `/api/auth/altcha` solving and replay rejection, independent 20/hr per-account quotas for signed-in citizens on the same shared Wi-Fi without triggering ALTCHA, and the 300/hr shared IP hard ceiling (`429` + `Retry-After`) for both signed-in and anonymous requests.
- **Citizen OAuth & conflict tests (`npm run test:oauth` — `tests/integration/oauth.integration.ts`):** Runs against the same local production build with a loopback mock OAuth server verifying PKCE `S256` and Facebook `appsecret_proof`. Tests Google/Facebook/GitHub sign-up & returning sign-in across email changes, OAuth-only account handling (password login, 2FA guard, email-confirmed GDPR delete, export), anti-hijacking password + 2FA confirmation on existing email conflicts, explicit `/profile` linking & last-method unlink guard, 2FA preservation on social login, staff isolation, and protocol attacks (login CSRF, state replay, provider mix-up, unverified email, cancellation).
- **Security regression tests (`npm run test:security` — `tests/integration/security-*.integration.ts`):** Runs against the same local production build, one file at a time because they share the database. Checks that each protection is really there: staff pages and routes with an invented cookie, roles, CSRF on every route that changes data (the routes are found by reading `src/app/api`), session and link expiry, cookie flags, exact security headers, brute force limits, OAuth `state`, other people's reports, and the exact database rights and policies, also after `db:migrate` on a database that drifted. Two tests need the internet, because the server asks Have I Been Pwned.
- **Attack replays (`npm run test:attacks` — `tests/integration/attacks.integration.ts`):** Runs against the same local production build. Repeats every attack that worked in the audit of 22 December 2026 (see `docs/security/audit-2026-12-22.md`): bursts of passwords and 2FA codes, locking an owner out, ALTCHA replay on another server instance, sign up in someone else's name, two admins removing each other, picture bombs, and rejected photos kept by the image optimizer.
- **Live CD smoke tests (`npm run test:live` — `tests/integration/live-smoke.ts`):** Secret-free checks against the deployed Vercel instance. One test signs in with an address nobody has and expects 401, which leaves two failed sign ins in the security log. Everything else only reads.

## Running locally

```bash
# Fast unit tests (no database needed)
npm test

# Smoke check against the live Vercel beta
npm run test:live

# PostGIS + RLS tests, on the local database and the .env from the README. They leave a few reports in it
npx tsx --conditions=react-server --env-file=.env --test tests/integration/db-rls.integration.ts
```

## Recommended repository settings (owner)

Vercel publishes `main` as soon as it changes, without waiting for these workflows.
To turn CI from advisory into a real merge gate, enable these two settings in GitHub (`Settings`):

1. **Branches → Branch protection rule for `main`**: require pull requests before merging and require the status checks `Lint, typecheck, unit tests, audit & build`, `PostGIS RLS, HTTP security & OWASP ZAP baseline`, `CodeQL SAST (JS/TS)`, and `Gitleaks secret scan` to pass.
2. **Code security → Dependabot alerts**: turn on security alerts so advisories surface immediately alongside the weekly Dependabot PRs.
