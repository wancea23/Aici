import "server-only";
import type postgres from "postgres";
import sql, { type Db } from "@/server/db/owner";
import { describeError } from "@/server/http/incident";
import type { ClientInfo } from "@/server/http/request";

type AuditEntry = {
  action: string;
  status: "success" | "failure";
  actorId?: string | null;
  targetType?: string;
  targetId?: string | null;
  client?: ClientInfo;
  details?: Record<string, unknown>;
};

// A failed log write is reported but never blocks the action itself. Given a transaction as db,
// the line is part of that change instead: the error goes on and undoes all of it.
export async function audit(entry: AuditEntry, db: Db = sql) {
  try {
    await db`
      insert into staff_audit_log (actor_id, action, target_type, target_id, status, ip, user_agent, details)
      values (
        ${entry.actorId ?? null}, ${entry.action}, ${entry.targetType ?? null}, ${entry.targetId ?? null},
        ${entry.status}, ${entry.client?.ip ?? null}, ${entry.client?.userAgent ?? null},
        ${sql.json((entry.details ?? {}) as postgres.JSONValue)}
      )
    `;
  } catch (err) {
    if (db !== sql) throw err;
    console.error("audit write failed", entry.action, describeError(err));
  }
}
