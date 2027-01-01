# Aici

See it. Report it. Fix it.

Aici lets a resident report an urban problem (a pothole, a broken streetlight, dumped
garbage) with a photo and a location, and lets a city hall see and handle those reports.

University project for the course Development of Secure Applications.

## Video

A 72 second tour of the app: reporting a problem, grouping duplicates, keeping the reporter's
data private, the city hall dashboard and the citizen profile. Turn the sound on.

https://github.com/user-attachments/assets/2431f0ec-a464-440a-950f-7d4c0c04a788

## Stack

- Next.js 16 with React 19 and TypeScript for the app
- Tailwind for the interface, lucide for the icons
- PostgreSQL with PostGIS for the data, hosted on Neon. Report photos are stored in the database too
- postgres.js for parameterized queries, zod for input validation
- sharp to clean every uploaded photo (EXIF and GPS removed, re encoded to WebP)
- AES-256-GCM from Node's crypto module to encrypt citizen data before it reaches the database
- MapLibre GL for the map, with OpenFreeMap tiles
- Login for staff and citizens: Argon2id password hashing (@node-rs/argon2) and an ALTCHA proof
  of work against password guessing and bots
- Optional two-step sign in with an authenticator app (TOTP, RFC 6238, written with node:crypto),
  qr for the setup QR code
- Optional citizen social sign in (Google, Facebook, GitHub) using OAuth 2.0 + PKCE (S256) with
  node:crypto and conflict-safe account linking
- nodemailer to send the sign up emails over SMTP with TLS
- node:test with tsx for the tests, ESLint 9 for linting

## Running it

You need Node 22.9 or newer (CI uses 24) and Docker, for the database. Everyone works on a database
of their own, on their own computer. It starts empty and holds only what you put in it.

1. Install the packages, exactly the versions in `package-lock.json`:

   ```
   npm ci
   ```

2. Start the database, PostgreSQL with PostGIS. It answers only on your computer:

   ```
   docker compose -f db/docker-compose.yml up -d
   ```

   If you already have a PostgreSQL with PostGIS, skip this, make an empty database there and put
   its address in `DATABASE_URL` at step 3.

3. Make your `.env`. The second command prints four lines with fresh random secrets, put them in
   `.env` instead of the four empty ones with the same names:

   ```
   cp .env.example .env
   node -e "for (const k of ['STAFF_PASSWORD_PEPPER','DATA_ENCRYPTION_KEY','ALTCHA_HMAC_KEY','APP_DB_PASSWORD']) console.log(k + '=' + require('crypto').randomBytes(32).toString('hex'))"
   ```

   Keep them for as long as you keep the database: with another `DATA_ENCRYPTION_KEY` the photos and
   descriptions in it can't be read. Everything else in the file can stay as it is.

4. Create the tables. The second command also gives `app_data`, the role the app reads reports with,
   the password from your `.env`. Without it the map and the report form answer with an error:

   ```
   npm run db:init
   npm run db:migrate
   ```

   Right after step 2 the database needs up to a minute to start. If it can't be reached yet, wait and
   run them again, running them twice does no harm.

5. Run the app:

   ```
   npm run dev
   ```

Open the address it prints. The report form is the home page and the public map is at
`/map`. The city hall view is at `/dashboard` and needs a staff account, see Staff accounts.

When a new version changes the database, run `npm run db:migrate` once more.

**Never put the address of the live database in your `.env`.** It holds real people's reports, and
from then on `npm run dev`, `db:migrate` and `staff:create` on your computer change the live site.
Only the people who deploy need it, see Deployment. If your `.env` still points at Neon from before,
make a new one with step 3, and delete `.env.local` if you have one: Next.js reads it before `.env`.

## Install it as an app

Aici is a PWA: on Android, open the site in Chrome and choose "Add to Home screen" from the menu;
on iPhone, use Share, then "Add to Home Screen" in Safari. It then opens from its own icon,
without the address bar, and a long press on the icon on Android goes straight to the map.

- `src/app/manifest.ts` the name, colors, icons and shortcuts of the installed app
- `public/sw.js` the service worker. Without internet it shows `public/offline.html` instead of the
  browser's error. It saves only that page and its stylesheet: pages, photos and API answers hold
  personal data and never stay on the phone. When you change an offline file, raise the number in
  `CACHE`
- `src/ui/RegisterServiceWorker.tsx` starts it, in production only. To try it locally use
  `npm run build` and `npm start`

## Citizen accounts

Citizens can still report without an account. Whoever wants one signs up at `/sign-up`
with an email and a password, and gets a link by email. The account only exists once they open
that link and type the password chosen at sign up; the page then says the email is verified and
they are signed in. Their account is at `/profile`.

When `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `FACEBOOK_CLIENT_ID`/`FACEBOOK_CLIENT_SECRET` or
`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` are set, citizens can also sign in or connect their
account with Google, Facebook or GitHub. Each provider uses OAuth 2.0 with PKCE (`S256`), a
cookie-bound one-time `state` (blocks login CSRF, replay and provider mix-up), `appsecret_proof`
on Facebook Graph API calls, and verified primary emails only. Lookups always use a keyed hash
of the immutable provider subject ID, never email alone, and OAuth access tokens are discarded
immediately. To prevent OAuth pre-hijacking and account conflicts, a new provider never auto-links
onto an existing account: existing email+password accounts must confirm their password (and 2FA
code if enabled) at `/sign-in/link`, and accounts created through another social provider link
new providers explicitly from `/profile`. Connecting one there asks for the password again (and
the 2FA code), or for a sign in from the last 10 minutes on accounts without a password, and a
password reset disconnects all of them. Social sign in never bypasses Aici's own TOTP 2FA,
and staff accounts stay strictly separate (invite-only).

Sending email needs an SMTP account in `.env`, see `.env.example`. Gmail works with an app
password. Without `SMTP_HOST`, `npm run dev` prints every email with its link in the terminal,
so the whole flow can be tried without sending anything. In production `APP_URL` has to be set
as well, the links in the emails are built from it.

A citizen who forgets the password asks for a link at `/forgot-password`. The link lasts 15
minutes, works once and opens `/new-password`, where the new password follows the same rules as
at sign up. Saving it signs the account out on every device, and an email tells the owner that
the password changed.

## Staff accounts

City hall staff sign in at `/login` with their email and password.

1. Create the first admin from the terminal. The password is asked for without showing it:

   npm run staff:create you@example.com admin

2. Sign in at `/login`.

3. Invite the rest of the team from `/admin`. The page gives you a link to pass on. An
   invitation lasts 48 hours. The admin can also make a password reset link (valid 15
   minutes), ask for a new password, change roles and deactivate accounts. For someone who
   lost both the phone and the backup codes, it can also turn off their two-step sign in.

Operators see the panel and change report status. Admins can also manage staff and read the
audit log.

## Report history

Picking a report in `/dashboard` opens its deadline, its history and a form to change the status
and write a message for the citizen. Every status change and every message becomes a line in
`report_events`, one for each report in the group. A rejection needs a reason.

The deadline is 30 calendar days from the day of the report, the general term for petitions in
the Administrative Code (art. 60). The panel shows the days left on every open report and counts
the overdue ones. It lists 50 groups a page, newest first; the numbers on top count all of them, and
pressing one shows only those. A report on Aici doesn't carry everything a formal petition needs, so the
count follows the legal term as a service target.

Citizens who reported from their account see each report's history on `/profile` and get an
email when something changes. The email only names the category, the day and the new status and
links to `/profile`, so the message itself stays behind the login. One citizen gets at most 10 of
these emails an hour.

## Tests

   npm test

Unit tests run in memory with no database. Additional integration, security, and live deployment
smoke suites (`npm run test:db`, `npm run test:http`, `npm run test:live`) and the GitHub Actions
CI/CD workflows (build check, PostGIS RLS tests, OWASP ZAP baseline, CodeQL, Gitleaks, and
post-deploy smoke checks) are documented in `docs/CI-CD.md`.

## Layout

Each feature keeps its screens and its logic in one folder.

- `src/app` only holds the routes: `(citizen)` for the public pages and citizen accounts,
  `(staff)` for the city hall pages, and `api`. The names in brackets don't show up in the URL
- `src/features/reports` the report form, the city hall board, history, duplicates, the deadline
  and the input validation
- `src/features/map` the maps and their shared setup
- `src/features/photos` the upload pipeline: shrinking in the browser, cleaning and face blur
  on the server
- `src/features/citizens` citizen accounts: sign up, sessions, password reset
- `src/features/staff` staff accounts: sessions, the access checks (`dal.ts`), the admin page
- `src/server` code shared by the whole backend: `db` (the owner and `app_data` connections),
  `security` (encryption, passwords, tokens, CSRF, throttling, ALTCHA, the audit log), `http`
  and `mail.ts`
- `src/ui` shared building blocks: the auth card, login form, icons, styles, date formatting
- `db` the schema (`init.sql`), `migrate.ts` which updates an existing database,
  `create-staff.ts` which creates a staff account from the terminal, and a Docker Compose
  file for a local database
- `tests` grouped the same way as `src`
- `research/` holds the domain, legal, security, and stack research behind the project

The pages used to have Romanian URLs (`/panou`, `/harta`, `/conectare` and so on). They
redirect permanently to the new ones, so old links and emails keep working.

## Security notes

Uploaded photos are re encoded on the server, which strips EXIF and GPS metadata before
anything is stored. Inputs are validated before they reach the database, database queries
are parameterized, and the connection to the database uses TLS.

Citizen data is encrypted by the app before it is stored: the photo, the description and the
exact location, each with AES-256-GCM and bound to its own report. The key lives in `.env`,
never in the database, so a dump, a backup or an SQL injection only yields ciphertext. The
database itself keeps the location rounded to about 100 m.

Staff login follows `research/c5_auth_design_report.md`. Passwords
are at least 15 characters, checked against known breaches through the Have I Been Pwned
range API, and stored as Argon2id hashes of an HMAC with a secret pepper. Sessions live in
the database, which keeps only a SHA-256 of the cookie token. A session ends after 30 minutes
without activity or 12 hours in total. The cookie is HttpOnly and SameSite=Lax, with the
`__Host-` prefix in production. Every page and API route checks the session against the
database, the proxy only redirects early. Requests that change something must come from our
own origin. Repeated failures slow down instead of locking the account, and after several
failures the login form asks for an ALTCHA proof of work. Staff join by invitation only, and
every sign in, account change and report status change is written to an audit log that the
database refuses to edit or delete.

Both kinds of account can turn on two-step sign in (2FA) from their account page: after the
password, the login asks for the 6 digit code of an authenticator app such as Microsoft
Authenticator or Google Authenticator (TOTP, RFC 6238: SHA-1, 30 seconds, one step of clock
drift either way). Turning it on asks for the password again and the first code from the app,
then shows 10 one-time backup codes once; turning it off asks for the password and a code.
The secret is encrypted like the citizen data and bound to its account, the backup codes are
kept only as SHA-256 hashes, and each app code works once (the last used 30 second step is
saved). Between the password and the code the browser holds only a 5 minute challenge cookie,
never a session. Wrong codes slow down per account and a right password doesn't reset that
counter. Turning it on signs out the other devices, and the owner gets an email when it is
turned on or off. The code is in `src/features/two-factor` and `src/server/security/totp.ts`.

Citizen accounts have their own tables and their own cookie, so a citizen session can never
open a staff page. They use the same hashing, breach check, throttling and origin checks as
staff, with the password rules people know from other sites: at least 8 characters, with an
upper case letter, a lower case letter and a special character. A sign up waits in its own
table until the link from the email is confirmed, so no account exists for an address nobody
confirmed. The link lasts 24 hours and works once. The page behind it asks for the password
chosen at sign up, so neither a mail scanner nor a person who didn't sign up can turn a
stranger's sign up into an account by opening the link. The sign up form answers the same way whether or not the address already has an account,
and everything that depends on it runs after the answer is sent, so neither the reply nor its
timing tells. The owner of an address that already has an account gets an email saying so. The
form always asks for the ALTCHA and takes at most 5 sign ups an hour for one address and 20 from
one network address, so it can't be used to flood an inbox. Links in emails are built from
`APP_URL`, never from the Host header of the request. Citizen emails are encrypted like the rest
of citizen data, and the database looks them up by a keyed hash of the address. Citizen sessions
end after an hour without activity or 30 days in total, and neither they nor the audit log keep
the citizen's network address or browser.

A password reset works the same way. The form always asks for the ALTCHA, answers the same
whether or not the address has an account, looks the account up only after the answer is sent,
and takes at most 3 requests an hour for one address. The database keeps only a SHA-256 of the
256 bit token, a new request replaces the older link, and using the link deletes it together with
every session of the account in one transaction. The page with the token in its address sends no
Referer header, and guessing tokens is throttled like the other links.

The browser shrinks each photo to at most 1600 px before sending it, so its GPS position and
the rest of its EXIF data never leave the phone. The server still cleans whatever arrives. The
public report form refuses uploads over 10 MB before reading them, and pictures over 65
megapixels before opening them. To protect against spam without
blocking a whole school, office or mobile NAT sharing one network address, submissions follow a
hybrid limit: up to 300 reports an hour per IP overall, 20 reports an hour per signed-in citizen
account (independent of other users on the same Wi-Fi), and for anonymous visitors 10 free reports
an hour per IP after which each submission asks for an ALTCHA proof of work.

The public map at `/map` shows every report that wasn't rejected, with its category, status
and date, at the point rounded to about 100 m. Photos and descriptions stay with the city hall,
unless `PUBLIC_DETAILS=true`, which the beta has on for now: then anyone sees them on the map
and in the duplicate check. Faces and plates are blurred automatically, but the detection can
miss one and nobody reviews a photo before it goes out. The `/privacy` page follows this setting.

## Row-level security

`reports`, `report_photos`, `citizen_users`, `citizen_signups` and `citizen_sessions` hold
personal data, but only the first two have an owner per row that the app's features actually
query by (a citizen viewing their own reports). The other three are looked up by a secret
token or a hashed email during login and sign up, before any identity is established, so
there is no "current citizen" yet to scope a policy by — adding one there would either do
nothing or break that bootstrapping, so they are left to the encryption and short-lived,
hashed tokens already protecting them.

For `reports` and `report_photos`, every ordinary query now runs as `app_data`, a Postgres
role with no more than `SELECT`, `INSERT` and (for `reports`) `UPDATE`, and row-level
security policies on both tables — not the owner role used for migrations and the auth code
that has to look accounts up before it knows who is asking. A citizen can see their own
reports and photos; anyone can see a report and its photo, unless it was rejected, in which
case only staff and the citizen who filed it still can; a citizen can only create a report
under their own id or anonymously, never someone else's. Before this, all of that was checked
only in application code, most visibly in the media route, which used to work out by hand
exactly what this PR now makes the database itself refuse. `withAccess` (`server/db/access.ts`)
sets who is asking — `app.citizen_id`, `app.is_staff`, `app.public_details` — as session-local
facts scoped to one transaction, so they never leak onto another request sharing a pooled
connection. `APP_DB_PASSWORD` is `app_data`'s login password, every database has its own; the
role and its policies are created by `db/init.sql` and `db/migrate.ts`, but only
`db/migrate.ts` sets the password.

`report_events` works the same way: staff read and add lines, a citizen reads the lines of their
own reports, and nobody else sees any. `app_data` can't update or delete a line, and a trigger
refuses edits even from the owner role, so the history can't be quietly rewritten. Messages are
encrypted like descriptions, and the audit log only records that a message was written.

Virus scanning comes in later work.

## Deployment

The beta runs on Vercel at https://aici-seven.vercel.app, in the Frankfurt region next to the
Neon database (see `vercel.json`). Vercel publishes `main` by itself: every merge is live a few
minutes later, and it doesn't wait for the tests on GitHub. So merge only when they are green.

The settings live in the Vercel project as secrets: `DATABASE_URL`, the four secrets from
`.env.example`, the SMTP settings, and `APP_URL=https://aici-seven.vercel.app`. Never copy them into
a local `.env`. `.vercelignore` keeps `data/` and `research/` out of the build. Vercel takes
requests of at most 4.5 MB, which is why the browser shrinks photos before sending them.

Vercel doesn't touch the database. When a change needs `db:migrate`, somebody who deploys runs it by
hand on the live database, so the new code has to work before that too. For that, keep the live
values in a separate file, `.env.live`. Git ignores it and the app never reads it:

```
npx tsx --conditions=react-server --env-file=.env.live db/migrate.ts
```

The file needs `DATABASE_URL`, `DATA_ENCRYPTION_KEY`, `STAFF_PASSWORD_PEPPER`, `ALTCHA_HMAC_KEY` and
`APP_DB_PASSWORD`, the same as on Vercel. Try the migration on your own database first, and delete the
file when you are done.
