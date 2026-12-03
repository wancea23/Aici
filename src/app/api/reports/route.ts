import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { withAccess } from "@/server/db/access";
import { outsideArea, reportInput } from "@/features/reports/validation";
import { cleanPhoto, looksLikeImage } from "@/features/photos/image";
import { photoFingerprint } from "@/features/photos/fingerprint";
import { MAX_REQUEST_BYTES, MAX_UPLOAD_BYTES } from "@/features/photos/upload-limits";
import { listReports } from "@/features/reports/queries";
import { encryptBytes, encryptText } from "@/server/security/crypto";
import { currentCitizen } from "@/features/citizens/session";
import { requireStaffApi } from "@/features/staff/dal";
import { clientInfo } from "@/server/http/request";
import { hit, rules } from "@/server/security/rate-limit";
import { fail, tooMany } from "@/server/http/responses";
import { safeRoute } from "@/server/http/safe-route";
import { sameOrigin } from "@/server/security/csrf";

export const runtime = "nodejs";

// The database keeps the location rounded to about 100 m. The exact point is encrypted.
const coarse = (x: number) => Math.round(x * 1000) / 1000;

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

  const ipKey = clientInfo(req).ip ?? "unknown";
  const limit = await hit(rules.reportIp, ipKey);
  if (limit.blocked) return tooMany(limit.retryAfter);

  const form = await req.formData();
  const photo = form.get("photo");

  const parsed = reportInput.safeParse({
    category: form.get("category"),
    description: form.get("description") ?? "",
    lat: form.get("lat"),
    lng: form.get("lng"),
  });
  if (!parsed.success) {
    const outside = parsed.error.issues.some((issue) => issue.message === outsideArea);
    return NextResponse.json({ error: outside ? outsideArea : "date invalide" }, { status: 400 });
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

  // The photo work is the slow part (resize, blur, re encode), so the session lookup in the
  // database runs at the same time instead of after it.
  const [clean, citizen] = await Promise.all([
    cleanPhoto(raw).catch(() => null),
    currentCitizen(),
  ]);
  if (!clean) {
    return NextResponse.json({ error: "fișierul nu e o imagine validă" }, { status: 400 });
  }

  const id = randomUUID();
  const { category, description, lat, lng } = parsed.data;

  // One transaction, so a report is never saved without its photo. Row-level security (see
  // db/init.sql) checks that an anonymous submission's citizen_id is null and a signed-in
  // citizen's is their own, matching the value inserted here either way. Both inserts go out
  // together and the database still runs them in this order, so the photo's policy sees the report.
  await withAccess({ citizenId: citizen?.id }, (tx) =>
    Promise.all([
      tx`
        insert into reports (id, category, description, location, geom, citizen_id)
        values (
          ${id}, ${category},
          ${encryptText(description, `report:${id}:description`)},
          ${encryptText(`${lat},${lng}`, `report:${id}:location`)},
          ST_SetSRID(ST_MakePoint(${coarse(lng)}, ${coarse(lat)}), 4326),
          ${citizen?.id ?? null}
        )
      `,
      tx`
        insert into report_photos (report_id, data, sha256)
        values (${id}, ${encryptBytes(clean, `report:${id}:photo`)}, ${photoFingerprint(clean)})
      `,
    ])
  );

  return NextResponse.json({ id }, { status: 201 });
}

// Submitting stays open to citizens, reading the list is for staff.
async function handleGet() {
  const auth = await requireStaffApi();
  if (!auth.ok) return auth.response;
  return NextResponse.json(await listReports(), { headers: { "Cache-Control": "no-store" } });
}

export const POST = safeRoute(handlePost);
export const GET = safeRoute(handleGet);
