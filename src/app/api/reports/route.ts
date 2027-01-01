import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { withAccess } from "@/server/db/access";
import { isUuid, outsideArea, reportInput, tooLong } from "@/features/reports/validation";
import { cleanPhoto, InvalidPhoto, looksLikeImage } from "@/features/photos/image";
import { QueueFull } from "@/features/photos/queue";
import { photoFingerprint } from "@/features/photos/fingerprint";
import { MAX_REQUEST_BYTES, MAX_UPLOAD_BYTES } from "@/features/photos/upload-limits";
import { readBoardView } from "@/features/reports/board";
import { listReports } from "@/features/reports/queries";
import { encryptBytes, encryptText } from "@/server/security/crypto";
import { currentCitizen, endCitizenSession } from "@/features/citizens/session";
import {
  checkAnonymousReportLimit,
  checkSignedInReportLimit,
  reportBlockedMessage,
  reportChallengeMessage,
  reportRateRules,
} from "@/features/reports/rate-limit";
import { requireStaffApi } from "@/features/staff/dal";
import { limitKey } from "@/server/http/request";
import { hit, hitFree, peek, rules } from "@/server/security/rate-limit";
import { verifyAltcha } from "@/server/security/altcha";
import { CITIZEN_COOKIE } from "@/server/security/cookie";
import { sha256 } from "@/server/security/tokens";
import { fail, tooMany, waitText } from "@/server/http/responses";
import { safeRoute } from "@/server/http/safe-route";
import { sameOrigin } from "@/server/security/csrf";

export const runtime = "nodejs";

// The database keeps the location rounded to about 100 m. The exact point is encrypted.
const coarse = (x: number) => Math.round(x * 1000) / 1000;

// The report's id, made from the secret key the form sends along. The same key from the same person
// always gives the same id, so a report that arrives twice is saved once. It doesn't work backwards:
// report ids are public on the map, but nobody can find the key that leads to one. The account is
// part of it, so a key means nothing when someone else sends it.
function idFromKey(key: string, citizenId?: string) {
  const hash = sha256(`report:${citizenId ?? "anonymous"}:${key.toLowerCase()}`);
  return hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
}

async function handlePost(req: NextRequest) {
  // Only from our own report form, like every other route that changes data. Found by the ZAP
  // scan: without it, any site could have its visitors' browsers file reports, each from its
  // own IP, past the per IP limit below.
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  // Checked from the header, before the body is read into memory. The proxy rejects the
  // same oversized requests earlier still, before they even reach this function.
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: "poza e prea mare" }, { status: 413 });
  }

  const ipKey = limitKey(req);
  const signedIn = await currentCitizen();
  // The form's "Trimite fără cont", offered after the session ran out.
  const anonymous = req.nextUrl.searchParams.get("anonymous") === "1";

  // A cookie whose session is over: this person still thinks they are signed in. Saved without an
  // owner, the report would never show up in their account, so nothing is saved until they choose.
  if (!signedIn && req.cookies.get(CITIZEN_COOKIE)?.value) {
    if (!anonymous) {
      return fail(401, "Sesiunea a expirat. Conectează-te din nou sau trimite fără cont.", { expired: true });
    }
    // They chose, so the dead cookie goes too and the next report is not asked again.
    await endCitizenSession();
  }
  const citizen = anonymous ? null : signedIn;

  // Reject already-capped IPs before reading the multipart body.
  const ipState = await peek(rules.reportIp, ipKey);
  if (ipState.blocked) {
    return tooMany(ipState.retryAfter, reportBlockedMessage("ip", waitText(ipState.retryAfter)));
  }

  // Not a form, or cut off for being too big without saying so in its header (chunked upload).
  const form = await req.formData().catch(() => null);
  if (!form) return NextResponse.json({ error: "date invalide" }, { status: 400 });

  // Sent again because the answer got lost: already saved, so it only gets the same answer, without
  // a second ALTCHA, a second round of photo cleaning or a place from the account's 20 an hour.
  const key = form.get("key");
  const keyed = typeof key === "string" && isUuid(key);
  const id = keyed ? idFromKey(key, citizen?.id) : randomUUID();
  if (keyed) {
    const [saved] = await withAccess({ citizenId: citizen?.id }, (tx) => tx`select 1 from reports where id = ${id}`);
    if (saved) {
      const repeats = await hit(reportRateRules.repeatIp, ipKey);
      if (repeats.blocked) {
        return tooMany(repeats.retryAfter, reportBlockedMessage("ip", waitText(repeats.retryAfter)));
      }
      return NextResponse.json({ id }, { status: 201 });
    }
  }

  if (citizen) {
    const gate = await checkSignedInReportLimit(ipKey, citizen.id, { peek, hit });
    if (!gate.ok) {
      return tooMany(gate.retryAfter, reportBlockedMessage(gate.scope, waitText(gate.retryAfter)));
    }
  } else {
    const rawAltcha = form.get("altcha");
    const altcha = typeof rawAltcha === "string" && rawAltcha.length > 0 ? rawAltcha : undefined;
    const gate = await checkAnonymousReportLimit(ipKey, altcha, { peek, hit, hitFree, verifyAltcha });
    if (!gate.ok) {
      if (gate.kind === "blocked") {
        return tooMany(gate.retryAfter, reportBlockedMessage(gate.scope, waitText(gate.retryAfter)));
      }
      return fail(400, reportChallengeMessage(gate.reason), { challenge: true });
    }
  }

  const photo = form.get("photo");

  const parsed = reportInput.safeParse({
    category: form.get("category"),
    description: form.get("description") ?? "",
    lat: form.get("lat"),
    lng: form.get("lng"),
  });
  if (!parsed.success) {
    const known = parsed.error.issues.find(({ message }) => message === outsideArea || message === tooLong);
    return NextResponse.json({ error: known?.message ?? "date invalide" }, { status: 400 });
  }
  if (!(photo instanceof File)) {
    return NextResponse.json({ error: "lipsește poza" }, { status: 400 });
  }
  if (photo.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: "poza e prea mare" }, { status: 413 });
  }

  const raw = Buffer.from(await photo.arrayBuffer());

  if (!looksLikeImage(raw)) {
    return NextResponse.json({ error: "fișierul nu e o imagine validă" }, { status: 400 });
  }

  let clean: Buffer;
  try {
    clean = await cleanPhoto(raw);
  } catch (err) {
    if (err instanceof QueueFull) {
      return fail(503, "Primim multe poze chiar acum. Mai încearcă peste câteva secunde.", {}, { "Retry-After": "10" });
    }
    if (err instanceof InvalidPhoto) {
      return NextResponse.json({ error: "fișierul nu e o imagine validă" }, { status: 400 });
    }
    // not the photo's fault, so safeRoute answers 500 and the log says what happened
    throw err;
  }

  const { category, description, lat, lng } = parsed.data;

  // One transaction, so a report is never saved without its photo. Row-level security (see
  // db/init.sql) checks that an anonymous submission's citizen_id is null and a signed-in
  // citizen's is their own, matching the value inserted here either way.
  await withAccess({ citizenId: citizen?.id }, async (tx) => {
    const [added] = await tx`
      insert into reports (id, category, description, location, geom, citizen_id)
      values (
        ${id}, ${category},
        ${encryptText(description, `report:${id}:description`)},
        ${encryptText(`${lat},${lng}`, `report:${id}:location`)},
        ST_SetSRID(ST_MakePoint(${coarse(lng)}, ${coarse(lat)}), 4326),
        ${citizen?.id ?? null}
      )
      on conflict do nothing
      returning id
    `;
    // The id exists already: the same report came twice at once, or it was rejected meanwhile, which
    // hides a report without an account from the check above. Its photo is saved too.
    if (!added) return;
    await tx`
      insert into report_photos (report_id, data, sha256)
      values (${id}, ${encryptBytes(clean, `report:${id}:photo`)}, ${photoFingerprint(clean)})
    `;
  });

  return NextResponse.json({ id }, { status: 201 });
}

// Submitting stays open to citizens, reading the list is for staff. One page at a time, with the
// same ?status and ?page as the panel.
async function handleGet(req: NextRequest) {
  const auth = await requireStaffApi();
  if (!auth.ok) return auth.response;
  const view = readBoardView(Object.fromEntries(req.nextUrl.searchParams));
  return NextResponse.json(await listReports(view), { headers: { "Cache-Control": "no-store" } });
}

export const POST = safeRoute(handlePost);
export const GET = safeRoute(handleGet);
