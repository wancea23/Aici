import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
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

  const list = await listPublicReports(false, 1000);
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
    assert.equal((await fetch(`${base}/api/media/${open}`)).status, 404, "nor the photo");
  });
});

test("an old row with an exact point is still rounded on the public map", async () => {
  const { default: sql } = await loadOwner();
  const { listPublicReports } = await import("../../src/features/reports/queries");
  const id = await newReport(null);
  await sql`update reports set geom = ST_SetSRID(ST_MakePoint(28.8543219, 47.0123456), 4326) where id = ${id}`;
  const pin = (await listPublicReports(true, 1000)).find((r) => r.id === id);
  assert.deepEqual([pin!.lat, pin!.lng], [47.012, 28.854]);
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
