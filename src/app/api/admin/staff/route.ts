import { z } from "zod";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { clientInfo } from "@/server/http/request";
import { fail, json } from "@/server/http/responses";
import { requireStaffApi } from "@/features/staff/dal";
import { createInvite, findStaffByEmail, linkFor } from "@/features/staff/accounts";
import { audit } from "@/server/security/audit";
import { safeRoute } from "@/server/http/safe-route";

const input = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(["operator", "admin"]),
});

// There is no email service yet, so the admin gets the link and passes it on.
async function handlePost(req: Request) {
  if (!sameOrigin(req)) return fail(403, "Cerere respinsă.");

  const auth = await requireStaffApi({ role: "admin" });
  if (!auth.ok) return auth.response;

  const parsed = input.safeParse(await readJson(req));
  if (!parsed.success) return fail(400, "Scrie un email valid și alege rolul.");
  const { email, role } = parsed.data;

  if (await findStaffByEmail(email)) return fail(409, "Există deja un cont cu acest email.");

  const token = await createInvite(email, role, auth.user.id);
  await audit({
    actorId: auth.user.id,
    action: "staff.invited",
    status: "success",
    targetType: "invite",
    client: clientInfo(req),
    details: { email, role },
  });
  return json({ link: linkFor(req, "/invite", token) });
}

export const POST = safeRoute(handlePost);
