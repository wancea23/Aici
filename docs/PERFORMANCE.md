# Reports under load

What was changed so a report reaches the database fast and each request costs the server and the
database as little as possible, how it was measured, and what is left for many thousands of
reports at the same moment.

## How it was measured

A local copy of the database schema (`db/init.sql`) in PGlite with PostGIS, filled with
**1,000,000 reports** (70% in Chisinau, like real use) and 200,000 rate limit rows. Each query was
run exactly as the app sends it, under the same row-level security role, median of several runs.
The app's own code (`withAccess`, the rate limit, the duplicate check, the report insert) was
then run through postgres.js against it, and `npm run db:migrate` was run on the 1M reports.

| Request | Before | After |
|---|---|---|
| Duplicate check (every report sends one) | 401 ms, reads the whole table | **1.4 ms**, same answers |
| Rate limit cleanup (2% of requests) | 58 ms, reads the whole table | **1.8 ms**, at most 500 rows |
| Public map list | 8 ms on **every** visit | 8 ms once per 15 s per server |
| `db:migrate` on 1M reports | reads all 1M rows, then 1 query per photo | **7 s** in total, reads only what needs work |
| Rate limit under a burst of 30 from one address | 30 of 30 passed (limit 20) | exactly 20 pass |

## What changed

- **The duplicate check uses an index now.** Under row-level security Postgres only uses an index
  for comparisons marked *leakproof*, and PostGIS's `&&` is not, so `reports_geom_idx` was never
  used by the app and every check read the whole table. Each report now has a `cell` column (its
  rounded map point as one number, filled in by the database) with a plain index on open reports.
  See `src/features/reports/cells.ts`.
- **Rate limit in one statement** (`hit()` and `hitFree()` in `rate-limit.ts`) for the report form
  and the duplicate check: one trip instead of two, and concurrent bursts can no longer slip past
  either the hard ceilings (`300/hr` per shared IP, `20/hr` per signed-in account) or the `10/hr`
  free anonymous threshold before ALTCHA. Rejected ALTCHA attempts never touch the shared IP
  counter. The cleanup deletes at most 500 old rows through a new index.
- **Fewer trips per request.** `withAccess` sets all row-level security facts in one statement.
  The report and its photo are sent to the database together (still one transaction). The
  session lookup runs while the photo is being cleaned instead of after.
- **Prepared statements** (`src/server/db/options.ts`). With `prepare: false` every query with a
  parameter took two trips (postgres.js first asks the parameter types). Now on for a direct
  address and off for a pooled one; `DB_PREPARE` overrides it.
- **Connections for serverless.** Idle connections close after 20 s, `DB_POOL_MAX` sets the pool
  size. A server has two pools, so it opens at most twice that many connections (before, the pages
  and the API routes each had their own owner pool, which made three).
- **A silent database is given up on.** A query without an answer is cancelled after 8 seconds and
  the visitor gets the usual error instead of an empty page. The largest photo and an export of
  2000 reports still fit in that time on a line of 10 Mbit/s to the database. Migrations have no limit.
- **Public map**: its list is kept in memory for 15 s (`src/server/short-cache.ts`), so a crowd
  opening the map causes one query, not one per visitor. A new report appears within 15 s.
- **Upload**: the phone shrinks the photo to 1600 px (what the server keeps anyway, about 40%
  smaller than before) as soon as it is picked, not after Send is pressed.
- **Map**: zoomed out, nearby pins become one bubble with their number, bigger where more reports
  are packed together; a click zooms in. Only what is on screen is drawn.
- **Map, first look**: `/map` opens with a picture of the streets and the real pins on it
  (`src/features/map/MapPreview.tsx`). The map itself starts at the first touch, mouse move or key
  anywhere on the page, from the same view, so nothing moves. If the picture does not reach the edges
  of the screen or would be enlarged more than 3 times, the map starts right away. Without a
  connection the picture stays, and the next touch tries again.
  The picture is placed by CSS (`.map-picture`), so it shows before any script runs. The map's code is
  fetched when the page is done and idle, except on 2G or with data saving on.
- **Less script on every page**: names, colors and icons of reports are in
  `src/features/reports/labels.ts`. The form checks stay in `validation.ts` on the server, with zod,
  which used to come along into the browser.

  The pictures are in `src/features/map/pictures`. To make them again, open a MapLibre map with the
  style from `setup.ts`, in the middle, zoom and size written in `MapPreview.tsx` (the tall one at a
  pixel ratio of 1.5), and save it as WebP.

## For the team

1. **Run `npm run db:migrate` once** after merging. It adds the `cell` column and two indexes. On
   the current beta database it takes a second; it locks new reports for about 6 s per million.
2. **Vercel + Neon:** use Neon's **pooled** connection string (the host with `-pooler`) for
   `DATABASE_URL` in Vercel, and set `DB_POOL_MAX=3`. Every Vercel instance opens its own pools
   (two of them: owner and app_data, so up to 6 connections), and many instances can run out of
   Neon's direct connections.
   Neon's pooler supports protocol-level prepared statements, the kind postgres.js uses
   (PgBouncer 1.22+, see https://neon.com/docs/connect/connection-pooling), so set
   `DB_PREPARE=true` there too, then check that a report still saves.
3. **Photo blurring (faces + license plates) moved to native ONNX Runtime + YuNet:**
   - Replaced pure-JS `@tensorflow/tfjs` + 10-tile 128×128 BlazeFace with **YuNet (`face_detection_yunet_2026may.onnx`, MIT, 224 KB)** running dual-scale (`960 px` + `320 px`) on native C++ `onnxruntime-node`.
   - Moved `plate-detector.onnx` (`yolo-v9-t-640`, MIT) from single-threaded `onnxruntime-web` WASM to native `onnxruntime-node` with a `1 + 2×2` overlapping tile grid (5 passes on large photos, 1 pass on photos `<= 720 px`), a reused tensor buffer, and a single raw-RGB decode + single-pass composite into WebP.
   - Measured end-to-end on a 1600×1200 JPEG (`cleanPhoto`, warm median): **3,621 ms → 226 ms (~16× faster)** — faces **910 ms → 25 ms (~36× faster, with higher crowd/distant-face recall)** and plates **2,507 ms → 98 ms (~25× faster)**.
   - Next step if upload traffic ever outgrows synchronous blurring: save the report first and blur in a background worker queue.
4. **Photos in object storage** (Vercel Blob, S3, R2) instead of `report_photos.data`: the
   database stays small and backups fast. The table comment in `init.sql` already plans this.
5. **Public map for very many reports**: it shows the newest 500. Showing more would mean asking
   the server for the visible area only, grouped by `cell`.
