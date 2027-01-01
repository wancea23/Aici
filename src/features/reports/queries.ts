import type postgres from "postgres";
import { withAccess } from "@/server/db/access";
import { decryptText } from "@/server/security/crypto";
import { staffEmails } from "@/features/staff/accounts";
import { PAGE_SIZE, type BoardTotals, type BoardView } from "@/features/reports/board";
import { ANSWER_DAYS } from "@/features/reports/deadline";
import { parseStoredLocation } from "@/features/reports/location";
import { closedStatuses, type Status } from "@/features/reports/validation";
import { shortCache } from "@/server/short-cache";

export type ReportEvent = {
  id: string;
  status: string;
  previous: string;
  note: string;
  // the message is stored but can't be decrypted
  damaged?: boolean;
  at: string;
  // who wrote it, only in the panel
  by?: string;
};

type RawEvent = { id: string; status: string; previous: string; note: string | null; at: string; staff_id?: string };

export type Report = {
  id: string;
  category: string;
  description: string;
  status: string;
  lat: number;
  lng: number;
  // staff only: true when lat/lng came from the encrypted exact location, false for older rows
  exactLocation?: boolean;
  // staff only: stored but can't be decrypted, so the panel can say it instead of showing nothing
  damaged?: { description: boolean; location: boolean };
  created_at: string;
  // reports grouped under this one, oldest first
  members: string[];
  // oldest first
  events: ReportEvent[];
  // staff only: when the server got the photo and its SHA-256 (null for older photos)
  photo?: { sha256: string | null; receivedAt: string } | null;
};

export type PublicReport = Pick<Report, "id" | "category" | "status" | "lat" | "lng" | "created_at"> & {
  // how many reports the pin stands for, itself included
  count: number;
};

// The most pins the public map gets.
export const PUBLIC_LIMIT = 500;

// What the public map shows: the point rounded to about 100 m even for old rows, no
// rejected reports, and one pin per group. No descriptions: this goes into the page, which search
// engines may list, so they come separately (listPublicDescriptions). No identity is set, so
// row-level security's public policy is what actually keeps rejected reports out, same as the
// explicit statuses below. It runs as app_public, so the reporter and the exact location can't be
// read here even by mistake.
//
// Past the limit, open reports go first: solved ones pile up for years and would push them off
// the map. Each list is read newest first on its own, so the index on created_at does the work.
// One "order by" over both would sort the whole table on every read.
export async function listPublicReports(limit = PUBLIC_LIMIT): Promise<PublicReport[]> {
  const rows = await withAccess({ publicOnly: true }, (sql) => {
    const newest = (statuses: postgres.Fragment) => sql`
      select r.id, r.category, r.status,
             round(ST_Y(r.geom)::numeric, 3)::float8 as lat,
             round(ST_X(r.geom)::numeric, 3)::float8 as lng,
             r.created_at
      from reports r
      where r.status in (${statuses}) and r.duplicate_of is null
      order by r.created_at desc
      limit ${limit}
    `;
    return sql`
      select shown.*, 1 + (select count(*) from reports m where m.duplicate_of = shown.id)::int as count
      from ((${newest(sql`'nou', 'in_lucru'`)}) union all (${newest(sql`'rezolvat'`)})) shown
      order by status = 'rezolvat', created_at desc
      limit ${limit}
    `;
  });
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    status: r.status,
    lat: r.lat,
    lng: r.lng,
    created_at: new Date(r.created_at).toISOString(),
    count: r.count,
  }));
}

// The public map's list is the same for every visitor, so it is read from the database at most
// once every 15 seconds per server. A new report shows up on the map within those 15 seconds.
export const cachedPublicReports = shortCache<void, PublicReport[]>(15_000, () => listPublicReports());

// The descriptions of the reports on the public map, by report id. Empty ones are left out.
export async function listPublicDescriptions(ids: string[]): Promise<Record<string, string>> {
  const rows = await withAccess(
    { publicOnly: true },
    (sql) => sql`
      select id, description from reports
      where id = any(${ids}) and status in ('nou', 'in_lucru', 'rezolvat') and duplicate_of is null
    `
  );
  const texts = rows.map((r) => [r.id, readDescription(r.id, r.description)] as const);
  return Object.fromEntries(texts.filter(([, text]) => text));
}

// Asked for when a visitor opens the first card on the map, the same answer for everyone.
export const cachedPublicDescriptions = shortCache<void, Record<string, string>>(15_000, async () =>
  listPublicDescriptions((await cachedPublicReports()).map((r) => r.id))
);

// lat/lng are the point rounded to about 100 m, same as the public map, for the profile's map.
export type CitizenReport = Pick<Report, "id" | "category" | "description" | "status" | "lat" | "lng" | "created_at" | "events">;

// A report's history as one json array, so the list stays a single query.
function eventsOf(sql: postgres.ISql, withAuthor: boolean) {
  return sql`
    coalesce((
      select json_agg(json_build_object(
        'id', e.id, 'status', e.status, 'previous', e.previous_status, 'note', e.note,
        'at', e.created_at${withAuthor ? sql`, 'staff_id', e.staff_id` : sql``}
      ) order by e.created_at)
      from report_events e where e.report_id = r.id
    ), '[]')
  `;
}

function readEvents(events: RawEvent[], authors?: Map<string, string>): ReportEvent[] {
  return events.map((e) => {
    const note = e.note ? readText(e.note, `event:${e.id}:note`) : "";
    return {
      id: e.id,
      status: e.status,
      previous: e.previous,
      note: note ?? "",
      ...(note === null ? { damaged: true } : {}),
      at: new Date(e.at).toISOString(),
      ...(authors ? { by: (e.staff_id && authors.get(e.staff_id)) || "" } : {}),
    };
  });
}

// One citizen's own submissions, most recent first. Status already reflects the whole
// group (see the status route), so a report grouped under another still shows correctly.
// Scoped by citizen_id here and, as a second line of defense, by row-level security too.
export async function listReportsForCitizen(citizenId: string, limit = 100): Promise<CitizenReport[]> {
  const rows = await withAccess({ citizenId }, (sql) => sql`
    select r.id, r.category, r.description, r.status,
           round(ST_Y(r.geom)::numeric, 3)::float8 as lat,
           round(ST_X(r.geom)::numeric, 3)::float8 as lng,
           r.created_at, ${eventsOf(sql, false)} as events
    from reports r
    where r.citizen_id = ${citizenId}
    order by r.created_at desc
    limit ${limit}
  `);
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    description: readDescription(r.id, r.description),
    status: r.status,
    lat: r.lat,
    lng: r.lng,
    created_at: new Date(r.created_at).toISOString(),
    events: readEvents(r.events),
  }));
}

export function readDescription(id: string, value: string) {
  return readText(value, `report:${id}:description`) ?? "";
}

// One row that can't be decrypted shouldn't take a whole page down: null means it is damaged.
function readText(value: string, context: string): string | null {
  try {
    return decryptText(value, context);
  } catch (err) {
    console.error("could not decrypt", context, err);
    return null;
  }
}

// The rule of answerDeadline() for the database: still open, and more than 30 calendar days in
// Chisinau since the report. The integration test checks that the two agree.
function isOverdue(sql: postgres.ISql) {
  return sql`(
    r.status not in ${sql([...closedStatuses])}
    and (now() at time zone 'Europe/Chisinau')::date
      - (r.created_at at time zone 'Europe/Chisinau')::date > ${ANSWER_DAYS}
  )`;
}

// All the groups, counted by the database, so the panel's numbers don't depend on the open page.
// Staff only, like listReports.
export async function countReports(): Promise<BoardTotals> {
  const rows = await withAccess({ staff: true }, (sql) => sql<{ status: Status; total: number; overdue: number }[]>`
    select r.status, count(*)::int as total, (count(*) filter (where ${isOverdue(sql)}))::int as overdue
    from reports r
    where r.duplicate_of is null
    group by r.status
  `);
  const totals: BoardTotals = { nou: 0, in_lucru: 0, rezolvat: 0, respins: 0, overdue: 0 };
  for (const row of rows) {
    totals[row.status] = row.total;
    totals.overdue += row.overdue;
  }
  return totals;
}

// One page of the panel, newest first, or the longest overdue first in that filter. One entry per
// group, its first report, with the ids of the ones grouped under it. A code finds the group of the
// report it belongs to. Staff only — the caller must have already checked that with
// requireStaffApi/requireStaffPage.
export async function listReports({ filter, page, code }: BoardView = { filter: null, page: 1 }): Promise<Report[]> {
  // The order of the list. The id decides between reports from the same moment, so none is on two
  // pages or on none.
  const order = (sql: postgres.TransactionSql) =>
    filter === "overdue" ? sql`r.created_at, r.id` : sql`r.created_at desc, r.id desc`;
  // The ids of the page first, and the rest only for those. In one query Postgres also worked out the
  // photo, the members and the history of every report on the pages before this one.
  const rows = await withAccess({ staff: true }, (sql) => sql`
    with page as materialized (
      select r.id from reports r
      where r.duplicate_of is null
        ${filter === "overdue" ? sql`and ${isOverdue(sql)}` : filter ? sql`and r.status = ${filter}` : sql``}
        ${code ? sql`and r.id = any(array(
          select coalesce(m.duplicate_of, m.id) from reports m
          where m.id between ${`${code}-0000-0000-0000-000000000000`} and ${`${code}-ffff-ffff-ffff-ffffffffffff`}
        ))` : sql``}
      order by ${order(sql)}
      limit ${PAGE_SIZE} offset ${(page - 1) * PAGE_SIZE}
    )
    select r.id, r.category, r.description, r.location, r.status,
           ST_Y(r.geom) as lat, ST_X(r.geom) as lng, r.created_at,
           p.sha256 as photo_sha256, p.created_at as photo_at,
           array(
             select m.id::text from reports m where m.duplicate_of = r.id order by m.created_at
           ) as members,
           ${eventsOf(sql, true)} as events
    from page
    join reports r on r.id = page.id
    left join report_photos p on p.report_id = r.id
    order by ${order(sql)}
  `);

  const authorIds = new Set<string>();
  for (const r of rows) for (const e of r.events as RawEvent[]) if (e.staff_id) authorIds.add(e.staff_id);
  const authors = await staffEmails([...authorIds]);

  // Plain objects with a string date, so they can be handed to client components.
  return rows.map((r) => {
    const description = readText(r.description, `report:${r.id}:description`);
    let lat: number = r.lat;
    let lng: number = r.lng;
    let exactLocation = false;
    // Rows from before encryption have no location yet and use the rounded point in geom.
    if (r.location) {
      try {
        const parsed = parseStoredLocation(decryptText(r.location, `report:${r.id}:location`));
        if (parsed) {
          lat = parsed.lat;
          lng = parsed.lng;
          exactLocation = true;
        }
      } catch (err) {
        // One broken row shouldn't take the whole panel down.
        console.error("could not decrypt report location", r.id, err);
      }
    }
    return {
      id: r.id,
      category: r.category,
      description: description ?? "",
      status: r.status,
      lat,
      lng,
      exactLocation,
      // a stored location that gave no point, unlike an old row that never had one
      damaged: { description: description === null, location: Boolean(r.location) && !exactLocation },
      created_at: new Date(r.created_at).toISOString(),
      members: r.members,
      events: readEvents(r.events, authors),
      photo: r.photo_at ? { sha256: r.photo_sha256, receivedAt: new Date(r.photo_at).toISOString() } : null,
    };
  });
}
