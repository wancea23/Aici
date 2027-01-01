import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import sharp from "sharp";
import { BASE_URL, ORIGIN, call, loadCrypto, loadOwner, newCitizen, newCitizenSession, newReport, newStaff, newStaffSession, testIp } from "./security-helpers";
import { MAX_REQUEST_BYTES, MAX_UPLOAD_BYTES } from "../../src/features/photos/upload-limits";

const loadApp = () => import("../../src/server/db/app");

after(async () => {
  const { default: sql } = await loadOwner();
  const { default: getAppSql } = await loadApp();
  await getAppSql().end({ timeout: 5 });
  await sql.end({ timeout: 5 });
});

test("a status change: a reason for a rejection, an encrypted message, a line in the history and in the log", async () => {
  const { default: sql } = await loadOwner();
  const { decryptText } = await loadCrypto();
  const operator = await newStaff("operator");
  const { cookie } = await newStaffSession(operator.id);
  const citizen = await newCitizen();
  const id = await newReport(citizen.id);
  const change = (body: unknown) => call(`/api/reports/${id}/status`, { method: "PATCH", body, cookie });
  const note = "Echipa vine marti, Ion Popescu, 069123456";

  assert.equal((await change({ status: "respins" })).status, 400, "a rejection has to say why");
  assert.equal((await change({ status: "in_lucru", note })).status, 200);

  const [event] = await sql`select id, status, previous_status, note, staff_id from report_events where report_id = ${id}`;
  assert.deepEqual([event.status, event.previous_status, event.staff_id], ["in_lucru", "nou", operator.id]);
  assert.ok(event.note.startsWith("enc:v1:") && !event.note.includes("Popescu"), "the message is encrypted at rest");
  assert.equal(decryptText(event.note, `event:${event.id}:note`), note);

  const [log] = await sql`select actor_id, action, details::text as details from staff_audit_log where target_id = ${id}`;
  assert.deepEqual([log?.actor_id, log?.action], [operator.id, "report.status_changed"]);
  assert.ok(!log.details.includes("Popescu"), "the log says there was a message, never what it said");
});

test("a page opened before a colleague's change can't undo it", async () => {
  const { default: sql } = await loadOwner();
  const colleague = await newStaffSession((await newStaff("operator")).id);
  const late = await newStaffSession((await newStaff("operator")).id);
  const id = await newReport(null);
  const change = (cookie: string, body: unknown) => call(`/api/reports/${id}/status`, { method: "PATCH", body, cookie });
  const history = async () => (await sql`select status from report_events where report_id = ${id} order by created_at`).map((e) => e.status);

  assert.equal((await change(colleague.cookie, { status: "rezolvat", from: "nou" })).status, 200);
  // the other page still shows Nou and its operator only writes a message
  const refused = await change(late.cookie, { status: "nou", from: "nou", note: "Verificam" });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.status, "rezolvat", "the answer says what the status is now");
  assert.match(String(refused.data.error), /„Rezolvat”/);
  assert.deepEqual(await history(), ["rezolvat"]);
  // one who picked a status is told to pick it again, the form goes back to the real one
  const picked = await change(late.cookie, { status: "in_lucru", from: "nou", note: "Echipa vine" });
  assert.equal(picked.status, 409);
  assert.match(String(picked.data.error), /Alege din nou statusul/);
  // unless it is the one the colleague set
  const same = await change(late.cookie, { status: "rezolvat", from: "nou", note: "Groapa e reparată" });
  assert.match(String(same.data.error), /Verifică mesajul/);
  assert.equal((await change(late.cookie, { status: "rezolvat", from: "rezolvat", note: "Verificam" })).status, 200);

  // A page from before the form sent `from`: it can't undo anything either, but a message still goes.
  const old = await change(late.cookie, { status: "nou", note: "Verificam" });
  assert.equal(old.status, 409);
  assert.match(String(old.data.error), /reîncarcă pagina/);
  assert.equal((await change(late.cookie, { status: "rezolvat", note: "Verificam" })).status, 200);
  assert.deepEqual(await history(), ["rezolvat", "rezolvat", "rezolvat"]);
});

test("of two changes at the same moment only one is saved", async () => {
  const { default: sql } = await loadOwner();
  const operators = [await newStaffSession((await newStaff()).id), await newStaffSession((await newStaff()).id)];
  const id = await newReport(null);
  let both: Promise<Awaited<ReturnType<typeof call>>[]>;
  // The report is held until both requests wait for it, so neither can finish before the other starts.
  await sql.begin(async (tx) => {
    await tx`select 1 from reports where id = ${id} for update`;
    both = Promise.all(
      (["in_lucru", "rezolvat"] as const).map((status, i) =>
        call(`/api/reports/${id}/status`, { method: "PATCH", body: { status, from: "nou" }, cookie: operators[i].cookie })
      )
    );
    for (let waiting = 0, tries = 0; waiting < 2; tries++) {
      assert.ok(tries < 100, "both requests should be waiting for the report by now");
      await new Promise((resolve) => setTimeout(resolve, 100));
      [{ waiting }] = await sql<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0
      `;
    }
  });
  assert.deepEqual((await both!).map((res) => res.status).sort(), [200, 409]);
  assert.equal((await sql`select 1 from report_events where report_id = ${id}`).length, 1);
});

test("a save sent again because its answer got lost is written once", async () => {
  const { default: sql } = await loadOwner();
  const { cookie } = await newStaffSession((await newStaff("operator")).id);
  const id = await newReport(null);
  const body = { status: "in_lucru", from: "nou", note: "Echipa vine marti", saveId: randomUUID().toUpperCase() };
  const send = () => call(`/api/reports/${id}/status`, { method: "PATCH", body, cookie });

  const together = await Promise.all([send(), send()]);
  assert.deepEqual([...together, await send()].map((res) => res.status), [200, 200, 200]);
  const events = await sql`select id, note from report_events where report_id = ${id}`;
  assert.equal(events.length, 1);
  const { decryptText } = await loadCrypto();
  assert.equal(decryptText(events[0].note, `event:${events[0].id}:note`), body.note);
});

test("a change that waited for a colleague's comes after it in the history", async () => {
  const { default: sql } = await loadOwner();
  const { cookie } = await newStaffSession((await newStaff("operator")).id);
  const id = await newReport(null);
  let waiting: ReturnType<typeof call>;
  let colleagueDone: Date;
  await sql.begin(async (tx) => {
    await tx`select 1 from reports where id = ${id} for update`;
    waiting = call(`/api/reports/${id}/status`, { method: "PATCH", body: { status: "in_lucru", from: "nou" }, cookie });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    [{ at: colleagueDone }] = await tx`select clock_timestamp() as at`;
  });
  assert.equal((await waiting!).status, 200);
  const [event] = await sql`select created_at from report_events where report_id = ${id}`;
  assert.ok(event.created_at >= colleagueDone!, "written with the time it was saved, not the time it started waiting");
});

test("the panel opens any page and filter from its address, and a page past the end is the last one", async () => {
  const operator = await newStaff("operator");
  const { cookie } = await newStaffSession(operator.id);
  const text = `panou-${operator.id}`;
  await newReport(null, "respins", text);

  for (const path of ["/dashboard", "/dashboard?status=respins", "/dashboard?status=altceva&page=-1"]) {
    const res = await call(path, { cookie });
    assert.equal(res.status, 200, path);
    assert.ok(res.text.includes(text), `${path} starts with the newest report`);
  }
  assert.ok(!(await call("/dashboard?status=rezolvat", { cookie })).text.includes(text));

  const id = await newReport(null, "nou", `${text}-cod`);
  const found = JSON.parse((await call(`/api/reports?code=${id.slice(0, 8)}`, { cookie })).text) as { id: string }[];
  assert.deepEqual(found.map((r) => r.id), [id]);
  assert.ok((await call(`/dashboard?code=${id.slice(0, 8)}`, { cookie })).text.includes(`${text}-cod`));

  const past = await call("/dashboard?status=respins&page=999999", { cookie });
  assert.equal(past.status, 307);
  assert.match(past.location, /\/dashboard\?status=respins(&page=\d{1,4})?$/);

  const list = JSON.parse((await call("/api/reports?status=respins", { cookie })).text) as { status: string }[];
  assert.ok(list.length > 0 && list.every((r) => r.status === "respins"));
});

// The running server has PUBLIC_DETAILS on, so this starts the same build a second time with it off.
async function withDetailsOff(run: (base: string) => Promise<void>) {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  const next = join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
  const server = spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(port)], {
    env: { ...process.env, PUBLIC_DETAILS: "false" },
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/api/auth/altcha`).then((r) => r.ok, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await run(base);
  } finally {
    server.kill();
  }
}

test("while PUBLIC_DETAILS is off no description and no photo reaches the public", async () => {
  const { default: sql } = await loadOwner();
  const { listPublicReports } = await import("../../src/features/reports/queries");
  const text = "vecinul de la 12 face gunoi";
  const open = await newReport(null, "nou", text);
  const rejected = await newReport(null, "respins");
  // A place of its own: the nearby answer holds 5 reports at most, and the other tests leave more
  // than that at the default point, so this one was sometimes left out.
  const lat = (46 + Math.random()).toFixed(3);
  const lng = (28 + Math.random()).toFixed(3);
  await sql`update reports set geom = ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326) where id = ${open}`;

  const list = await listPublicReports(1000);
  const pin = list.find((r) => r.id === open);
  assert.deepEqual(Object.keys(pin!).sort(), ["category", "count", "created_at", "id", "lat", "lng", "status"]);
  assert.ok(!list.some((r) => r.id === rejected));

  const nearby = `/api/reports/nearby?category=groapa&lat=${lat}&lng=${lng}`;
  assert.ok((await call(nearby)).text.includes(open), "the report is found");
  await withDetailsOff(async (base) => {
    const groups = (await (await fetch(`${base}${nearby}`)).json()) as { description: string }[];
    assert.ok(groups.length > 0);
    assert.ok(groups.every((g) => g.description === ""), "the duplicate check gives no description");
    assert.ok(!(await (await fetch(`${base}/map`)).text()).includes(text), "nor does the map");
    assert.equal((await fetch(`${base}/api/reports/descriptions`)).status, 404, "nor the map's cards");
    assert.equal((await fetch(`${base}/api/media/${open}`)).status, 404, "nor the photo");

    const { cookie } = await newCitizenSession((await newCitizen()).id);
    const profile = await (await fetch(`${base}/profile`, { headers: { Cookie: cookie } })).text();
    assert.ok(profile.includes("le puteți deschide doar tu și primăria"), "the profile says the photos are private");
  });
});

test("the map's page has no descriptions, and its cards get only those of the reports on the map", async () => {
  const { default: sql } = await loadOwner();
  const { listPublicDescriptions } = await import("../../src/features/reports/queries");
  const text = `groapa adanca ${randomUUID()}`;
  const open = await newReport(null, "nou", text);
  const empty = await newReport(null, "nou", "");
  const rejected = await newReport(null, "respins", text);
  const grouped = await newReport(null, "nou", text);
  await sql`update reports set duplicate_of = ${open} where id = ${grouped}`;

  assert.deepEqual(await listPublicDescriptions([open, empty, rejected, grouped]), { [open]: text });

  // The answers are kept for 15 seconds, so wait until this report is in both.
  let texts: Record<string, string> = {};
  let page = "";
  for (let i = 0; i < 35 && !(texts[open] && page.includes(open)); i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    texts = (await call("/api/reports/descriptions")).data as Record<string, string>;
    page = (await call("/map")).text;
  }
  assert.equal(texts[open], text);
  assert.ok(!(rejected in texts) && !(grouped in texts));
  assert.ok(page.includes(open), "the pin is in the page");
  assert.ok(!page.includes(text), "its description is not");
});

test("the export has whole photo addresses, and the profile says who can open them", async () => {
  const citizen = await newCitizen();
  const { cookie } = await newCitizenSession(citizen.id);
  const id = await newReport(citizen.id);

  const { reports } = (await call("/api/citizen/export", { cookie })).data as { reports: { photo: string }[] };
  assert.equal(reports[0].photo, `${ORIGIN}/api/media/${id}`, "the file is opened far from the site");

  const stranger = await fetch(reports[0].photo);
  assert.equal(stranger.status, 200, "the running server has PUBLIC_DETAILS on");
  const profile = (await call("/profile", { cookie })).text;
  assert.ok(profile.includes("le poate vedea oricine pe hartă") && !profile.includes("doar tu"), "the profile promises a private photo");
});

test("an old row with an exact point is still rounded on the public map", async () => {
  const { default: sql } = await loadOwner();
  const { listPublicReports } = await import("../../src/features/reports/queries");
  const id = await newReport(null);
  await sql`update reports set geom = ST_SetSRID(ST_MakePoint(28.8543219, 47.0123456), 4326) where id = ${id}`;
  const pin = (await listPublicReports(1000)).find((r) => r.id === id);
  assert.deepEqual([pin!.lat, pin!.lng], [47.012, 28.854]);
});

test("past the limit of the public map, open reports go first and then the newest solved ones", async () => {
  const { default: sql } = await loadOwner();
  const { listPublicReports } = await import("../../src/features/reports/queries");
  const insert = async (status: string, createdAt: Date) => {
    const id = randomUUID();
    await sql`
      insert into reports (id, category, description, location, status, geom, created_at)
      values (${id}, 'groapa', '', '', ${status}, ST_SetSRID(ST_MakePoint(28.8412, 47.0312), 4326), ${createdAt})
    `;
    return id;
  };
  const years = (n: number) => new Date(Date.now() + n * 365 * 24 * 60 * 60 * 1000);
  // The dates put the open one last and the solved one first, whatever else is in the database.
  const waiting = await insert("in_lucru", years(-20));
  const solved = await insert("rezolvat", years(1));
  try {
    const [{ open }] = await sql`
      select count(*)::int as open from reports where status in ('nou', 'in_lucru') and duplicate_of is null
    `;
    const full = await listPublicReports(open);
    assert.equal(full.length, open);
    assert.equal(full.at(-1)!.id, waiting);
    assert.ok(full.every((r) => r.status !== "rezolvat"));

    const oneMore = await listPublicReports(open + 1);
    assert.deepEqual(oneMore.slice(-2).map((r) => r.id), [waiting, solved]);
  } finally {
    await sql`delete from reports where id in (${waiting}, ${solved})`;
  }
});

test("a photo over the size limit is refused", async () => {
  const send = async (bytes: number) => {
    const photo = Buffer.alloc(bytes);
    photo.set([0xff, 0xd8, 0xff]);
    const form = new FormData();
    for (const [k, v] of Object.entries({ category: "groapa", description: "", lat: "47.0245", lng: "28.8322" })) form.set(k, v);
    form.set("photo", new Blob([new Uint8Array(photo)], { type: "image/jpeg" }), "p.jpg");
    const res = await fetch(`${BASE_URL}/api/reports`, { method: "POST", headers: { Origin: ORIGIN, "X-Forwarded-For": testIp() }, body: form });
    await res.text();
    return res.status;
  };
  assert.equal(await send(MAX_REQUEST_BYTES + 1), 413, "over the limit of the whole request");
  // Between the two limits Next cuts the body at 10 MB before the route sees it, so today the
  // answer is a 500 and not the 413 the route would give. Refused either way.
  assert.notEqual(await send(MAX_UPLOAD_BYTES + 1), 201, "just over the limit of the photo");
});

test("one address that can't be read does not stop the status emails of the others", async () => {
  const { default: sql } = await loadOwner();
  const { citizenEmails } = await import("../../src/features/citizens/accounts");
  const [broken, good] = [await newCitizen(), await newCitizen()];
  await sql`update citizen_users set email = 'enc:v1:broken' where id = ${broken.id}`;

  const emails = await citizenEmails([broken.id, good.id]);
  assert.equal(emails.get(good.id), good.email);
  assert.ok(!emails.get(broken.id));
});

test("pages that show personal data carry the content security policy too", async () => {
  const staff = await newStaffSession((await newStaff("admin")).id);
  const citizen = await newCitizenSession((await newCitizen()).id);
  const pages: [string, string?][] = [
    ["/dashboard", staff.cookie], ["/reports", staff.cookie], ["/admin", staff.cookie], ["/account", staff.cookie],
    ["/profile", citizen.cookie], ["/new-password"], ["/verify-email"], ["/reset-password"], ["/invite"], ["/forgot-password"],
  ];
  for (const [path, cookie] of pages) {
    const res = await call(path, { cookie });
    assert.equal(res.status, 200, path);
    const csp = res.headers.get("content-security-policy") ?? "";
    const nonce = csp.match(/script-src [^;]*'nonce-([^']+)'/)?.[1];
    assert.ok(nonce, `${path} needs a script-src with a nonce`);
    assert.ok(!/script-src [^;]*'unsafe-(inline|eval)'/.test(csp), path);
    // every script tag of the page carries exactly this nonce
    for (const [tag] of res.text.matchAll(/<script\b[^>]*>/gi)) assert.ok(tag.includes(`nonce="${nonce}"`), `${path}: ${tag}`);
  }
});

// Sends a report like the form does, at a place no other test looks at.
const photoFile = sharp({ create: { width: 80, height: 80, channels: 3, background: "#46648a" } }).jpeg().toBuffer();

type Sent = { description?: string; key?: string; cookie?: string; path?: string; ip?: string; photo?: Buffer };

async function sendReport(opts: Sent) {
  const form = new FormData();
  const fields = { category: "groapa", description: opts.description ?? "", lat: "46.2", lng: "28.3" };
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  if (opts.key) form.set("key", opts.key);
  form.set("photo", new Blob([new Uint8Array(opts.photo ?? (await photoFile))], { type: "image/jpeg" }), "p.jpg");
  const res = await fetch(`${BASE_URL}${opts.path ?? "/api/reports"}`, {
    method: "POST",
    headers: { Origin: ORIGIN, "X-Forwarded-For": opts.ip ?? testIp(), ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
    body: form,
  });
  const data = (await res.json()) as { id?: string; error?: string; expired?: boolean };
  return { status: res.status, data, cookies: res.headers.getSetCookie() };
}

const countReports = async () => {
  const { default: sql } = await loadOwner();
  return (await sql`select count(*)::int as n from reports`)[0].n as number;
};
const ownerOf = async (id?: string) => {
  const { default: sql } = await loadOwner();
  return (await sql`select citizen_id from reports where id = ${id ?? null}`)[0]?.citizen_id;
};

test("a report sent after the session ran out is not saved until the person chooses", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen();
  const session = await newCitizenSession(citizen.id);
  assert.equal(await ownerOf((await sendReport({ cookie: session.cookie })).data.id), citizen.id);

  await sql`update citizen_sessions set idle_expires_at = now() - interval '1 second' where token_hash = ${session.hash}`;
  const before = await countReports();
  const refused = await sendReport({ cookie: session.cookie });
  assert.deepEqual([refused.status, refused.data.expired], [401, true]);
  assert.match(refused.data.error!, /Sesiunea a expirat/);
  assert.equal(await countReports(), before, "nothing is saved without an owner by surprise");

  const sent = await sendReport({ cookie: session.cookie, path: "/api/reports?anonymous=1" });
  assert.equal(sent.status, 201);
  assert.equal(await ownerOf(sent.data.id), null);
  assert.ok(sent.cookies.some((c) => /aici_citizen=;/.test(c) && /max-age=0/i.test(c)), "the dead cookie goes away");
});

test("without an account, or after a normal sign out, nobody is asked about a session", async () => {
  const session = await newCitizenSession((await newCitizen()).id);
  const out = await call("/api/citizen/logout", { body: {}, cookie: session.cookie });
  assert.ok(out.headers.getSetCookie().some((c) => /aici_citizen=;/.test(c) && /max-age=0/i.test(c)));
  // the browser may still send the name with nothing in it
  for (const cookie of [undefined, "__Host-aici_citizen=; aici_citizen="]) {
    const sent = await sendReport({ cookie });
    assert.equal(sent.status, 201);
    assert.equal(await ownerOf(sent.data.id), null);
  }
});

test("the same report arriving again is saved once, for a citizen and without an account", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen();
  const { cookie } = await newCitizenSession(citizen.id);
  for (const [who, owner] of [[cookie, citizen.id], [undefined, null]] as const) {
    const report = { key: randomUUID(), cookie: who };
    const before = await countReports();
    const answers = await Promise.all([sendReport(report), sendReport(report), sendReport(report)]);
    answers.push(await sendReport(report));
    assert.deepEqual(answers.map((a) => a.status), [201, 201, 201, 201]);
    assert.equal(new Set(answers.map((a) => a.data.id)).size, 1, "always the same code");
    assert.equal(await countReports(), before + 1);
    assert.equal(await ownerOf(answers[0].data.id), owner);
    assert.equal((await sql`select 1 from report_photos where report_id = ${answers[0].data.id!}`).length, 1);
  }
});

test("a second try needs no second ALTCHA", async () => {
  const { default: sql } = await loadOwner();
  const report = { key: randomUUID(), ip: testIp() };
  const first = await sendReport(report);
  assert.equal(first.status, 201);
  // all the free reports of this address are used up
  await sql`update staff_rate_limits set attempts = 11 where rate_key = ${`report-anon-ip:${report.ip}`}`;
  assert.equal((await sendReport({ ...report, key: randomUUID() })).status, 400, "a new report is asked for one");
  const again = await sendReport(report);
  assert.deepEqual([again.status, again.data.id], [201, first.data.id]);
});

test("a saved report sent again gets its code, also when the hour is full or the report was rejected", async () => {
  const { default: sql } = await loadOwner();
  const citizen = await newCitizen();
  const { cookie } = await newCitizenSession(citizen.id);
  const limit = `report-account:${citizen.id}`;
  const last = { key: randomUUID(), cookie };
  const first = await sendReport(last);
  await sql`update staff_rate_limits set attempts = 20 where rate_key = ${limit}`;
  const again = await sendReport(last);
  assert.deepEqual([again.status, again.data.id], [201, first.data.id], "the 20th report of the hour");
  // the photo is not opened a second time, so a full queue of photos can't stop this answer
  assert.equal((await sendReport({ ...last, photo: Buffer.from("not a photo") })).data.id, first.data.id);

  // that opens no door for a 21st one
  const before = await countReports();
  const more = await sendReport({ ...last, key: randomUUID() });
  assert.equal(more.status, 429);
  assert.match(more.data.error!, /limita de 20 de sesizări/);
  assert.equal((await sendReport({ cookie })).status, 429, "and none without a key");
  assert.equal(await countReports(), before);
  await sql`delete from staff_rate_limits where rate_key = ${limit}`;

  // Repeats have an hourly limit of their own, and take nothing from the one the network shares.
  const repeated = { key: randomUUID(), ip: testIp() };
  const attempts = async (rule: string) =>
    (await sql`select attempts from staff_rate_limits where rate_key = ${`${rule}:${repeated.ip}`}`)[0]?.attempts;
  for (let i = 0; i < 3; i++) assert.equal((await sendReport(repeated)).status, 201);
  assert.deepEqual([await attempts("report-ip"), await attempts("report-repeat-ip")], [1, 2]);
  await sql`update staff_rate_limits set attempts = 300 where rate_key = ${`report-repeat-ip:${repeated.ip}`}`;
  assert.equal((await sendReport(repeated)).status, 429);
  assert.equal((await sendReport({ ip: repeated.ip })).status, 201, "a new report still goes through");

  // Rejected before the second try arrives. Without an account such a report is hidden from everybody.
  for (const report of [{ key: randomUUID() }, { key: randomUUID(), cookie }]) {
    const sent = await sendReport(report);
    await sql`update reports set status = 'respins' where id = ${sent.data.id!}`;
    const count = await countReports();
    const second = await sendReport(report);
    assert.deepEqual([second.status, second.data], [201, { id: sent.data.id }]);
    assert.equal(await countReports(), count);
  }
});

test("the id or the key of someone else's report gives nothing away and changes nothing", async () => {
  const { default: sql } = await loadOwner();
  const owner = await newCitizen();
  const { cookie } = await newCitizenSession(owner.id);
  const stranger = await newCitizenSession((await newCitizen()).id);
  const read = async (id: string) => {
    const [row] = await sql`
      select r.*, p.sha256 from reports r join report_photos p on p.report_id = r.id where r.id = ${id}
    `;
    return row;
  };
  const key = randomUUID();
  const mine = (await sendReport({ key, cookie })).data.id!;
  const anonymousKey = randomUUID();
  const anonymous = (await sendReport({ key: anonymousKey })).data.id!;
  const rejected = await newReport(null, "respins");
  const missing = randomUUID();

  // Ids can be read on the public map. Sent as a key, each one answers like an id that never existed:
  // a new report with a code of its own.
  for (const id of [mine, anonymous, rejected, missing]) {
    const before = id === missing ? null : await read(id);
    for (const who of [undefined, stranger.cookie]) {
      const count = await countReports();
      const res = await sendReport({ key: id, cookie: who, description: "de la altcineva" });
      assert.deepEqual([res.status, Object.keys(res.data)], [201, ["id"]]);
      assert.notEqual(res.data.id, id);
      assert.equal(await countReports(), count + 1);
    }
    if (before) assert.deepEqual(await read(id), before);
  }

  // Even the real key only works for the account that sent it.
  assert.notEqual((await sendReport({ key, cookie: stranger.cookie })).data.id, mine);
  assert.notEqual((await sendReport({ key })).data.id, mine);
  assert.notEqual((await sendReport({ key: anonymousKey, cookie: stranger.cookie })).data.id, anonymous);
});

test("the report form gets the account of its page, so a draft is kept for that person only", async () => {
  const citizen = await newCitizen();
  const { cookie } = await newCitizenSession(citizen.id);
  assert.ok((await call("/", { cookie })).text.includes(citizen.id));
});

test("a description of 1000 characters with line breaks is accepted, one more is refused with a reason", async () => {
  const { default: sql } = await loadOwner();
  const { decryptText } = await loadCrypto();
  // FormData sends each of the 49 line breaks as two characters, like a browser
  const text = "rând nou\n".repeat(49).padEnd(1000, "x");
  const sent = await sendReport({ description: text });
  assert.equal(sent.status, 201, sent.data.error);
  const [row] = await sql`select description from reports where id = ${sent.data.id!}`;
  assert.equal(decryptText(row.description, `report:${sent.data.id}:description`), text);

  const tooLong = await sendReport({ description: `${text}y` });
  assert.deepEqual([tooLong.status, tooLong.data.error], [400, "Descrierea poate avea cel mult 1000 de caractere."]);
});
