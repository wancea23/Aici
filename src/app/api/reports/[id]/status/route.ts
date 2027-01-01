import { after } from "next/server";
import { randomUUID } from "node:crypto";
import { withAccess } from "@/server/db/access";
import { categoryLabels, statusLabels, type Category, type Status } from "@/features/reports/labels";
import { isUuid, statusInput } from "@/features/reports/validation";
import { encryptText } from "@/server/security/crypto";
import { formatDay } from "@/ui/format";
import { appUrl, canSendMail, sendMail, statusMail } from "@/server/mail";
import { requireStaffApi } from "@/features/staff/dal";
import { sameOrigin } from "@/server/security/csrf";
import { readJson } from "@/server/http/read-json";
import { clientInfo } from "@/server/http/request";
import { fail, json } from "@/server/http/responses";
import { audit } from "@/server/security/audit";
import { citizenEmails } from "@/features/citizens/accounts";
import { countAttempt, rules } from "@/server/security/rate-limit";
import { safeRoute } from "@/server/http/safe-route";

type GroupRow = { id: string; category: string; status: string; citizen_id: string | null; created_at: Date };

async function handlePatch(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!sameOrigin(req)) return fail(403, "cerere respinsă");

  const auth = await requireStaffApi();
  if (!auth.ok) return auth.response;

  const { id } = await params;
  if (!isUuid(id)) {
    return fail(404, "sesizare inexistentă");
  }

  const body = await readJson(req);
  const parsed = statusInput.safeParse(body);
  if (!parsed.success) {
    const noteIssue = parsed.error.issues.find((issue) => issue.path[0] === "note");
    return fail(400, noteIssue?.message ?? "status invalid");
  }
  const { status, note, from, saveId } = parsed.data;

  // A group changes together: its first report and the ones grouped under it. Every report
  // whose status changes, or that gets a message, gets a line in its history. requireStaffApi
  // already verified this request, so app.is_staff is safe to set for row-level security.
  const result = await withAccess({ staff: true }, async (tx) => {
    const [root] = await tx`
      select id, status from reports
      where id = (select coalesce(duplicate_of, id) from reports where id = ${id})
      for update
    `;
    if (!root) return null;

    const group = await tx<GroupRow[]>`
      select id, category, status, citizen_id, created_at from reports
      where id = ${root.id} or duplicate_of = ${root.id}
      order by created_at
      for update
    `;
    const answer = { id: root.id as string, from: root.status as Status, touched: [] as GroupRow[], conflict: false };

    // The same save sent again because its answer got lost: it is already in the history.
    if (saveId) {
      const [saved] = await tx`
        select 1 from report_events where id = ${saveId} and report_id in ${tx(group.map((r) => r.id))}
      `;
      if (saved) return answer;
    }

    // The status the operator saw must still be the real one, or an old page would undo a colleague's
    // work. A page opened before the form sent it may still add a message or change a new report.
    const seen = from ?? (status === root.status ? status : "nou");
    if (root.status !== seen) return { ...answer, conflict: true };

    const touched = group.filter((r) => r.status !== status || note !== "");
    if (touched.length > 0) {
      await tx`
        update reports set status = ${status}
        where (id = ${root.id} or duplicate_of = ${root.id}) and status <> ${status}
      `;
      for (const [i, r] of touched.entries()) {
        const eventId = i === 0 && saveId ? saveId : randomUUID();
        // clock_timestamp() is the moment of this insert. now() is when the transaction started, before
        // it waited for a colleague's, and could put the two lines in the wrong order.
        await tx`
          insert into report_events (id, report_id, status, previous_status, note, staff_id, created_at)
          values (${eventId}, ${r.id}, ${status}, ${r.status},
                  ${note ? encryptText(note, `event:${eventId}:note`) : null}, ${auth.user.id}, clock_timestamp())
        `;
      }
    }
    return { ...answer, touched };
  });

  if (!result) {
    return fail(404, "sesizare inexistentă");
  }
  if (result.conflict) {
    // The form goes back to the real status, so one picked by the operator has to be picked again.
    const next = !from
      ? "Copiază mesajul și reîncarcă pagina."
      : status !== from && status !== result.from
        ? "Alege din nou statusul, apoi salvează."
        : "Verifică mesajul și salvează din nou.";
    return fail(
      409,
      `Statusul a fost schimbat între timp în „${statusLabels[result.from]}”. Nu s-a salvat nimic. ${next}`,
      { status: result.from }
    );
  }
  if (result.touched.length === 0) {
    return json({ ok: true });
  }

  const changed = result.touched.filter((r) => r.status !== status).length;
  await audit({
    actorId: auth.user.id,
    action: changed > 0 ? "report.status_changed" : "report.note_added",
    status: "success",
    targetType: "report",
    targetId: result.id,
    client: clientInfo(req),
    // whether there was a message, never the message itself
    details: { from: result.from, to: status, reports: result.touched.length, note: note !== "" },
  });

  // One email per citizen, even with several of their reports in the group.
  const reporters = new Map<string, GroupRow>();
  for (const r of result.touched) {
    if (r.citizen_id && !reporters.has(r.citizen_id)) reporters.set(r.citizen_id, r);
  }
  const base = appUrl(req);
  if (reporters.size > 0) {
    after(async () => {
      if (!base || !canSendMail()) {
        console.error("status emails skipped, email is not set up");
        return;
      }
      const emails = await citizenEmails([...reporters.keys()]).catch((err) => {
        console.error("status emails skipped, could not read the addresses", err);
        return new Map<string, string>();
      });
      for (const [citizenId, report] of reporters) {
        const to = emails.get(citizenId);
        if (!to) continue;
        try {
          if ((await countAttempt(rules.statusMail, citizenId)) > rules.statusMail.max) {
            console.error("status email skipped, this citizen reached the hourly limit", report.id);
            continue;
          }
          await sendMail(
            statusMail(
              to,
              {
                category: categoryLabels[report.category as Category] ?? report.category,
                reportedOn: formatDay(report.created_at.toISOString()),
                status: statusLabels[status as Status],
                statusChanged: report.status !== status,
                hasNote: note !== "",
              },
              base
            )
          );
        } catch (err) {
          console.error("status email failed", report.id, err);
        }
      }
    });
  }

  return json({ ok: true });
}

export const PATCH = safeRoute(handlePatch);
