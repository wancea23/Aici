import "server-only";
import type postgres from "postgres";
import getAppSql from "@/server/db/app";

export type AccessContext = {
  citizenId?: string;
  staff?: boolean;
  publicDetails?: boolean;
  // Anonymous reads only. Runs as app_public, which can't read the reporter or the exact location.
  publicOnly?: boolean;
};

// Runs fn on the restricted app_data connection (see server/db/app.ts), with the caller's
// identity set as session-local facts the row-level security policies in db/init.sql read:
// app.citizen_id, app.is_staff, app.public_details. set_config's third argument scopes each
// one to this one transaction, so nothing leaks onto a pooled connection's next transaction.
export async function withAccess<T>(
  ctx: AccessContext,
  fn: (tx: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  // begin()'s declared return type is UnwrapPromiseArray<T>, which only differs from T when T
  // itself is an array — never the case for anything this function is used for.
  return getAppSql().begin<T>(async (tx) => {
    // All the facts in one statement, one trip to the database instead of one per fact. A fact
    // that doesn't apply is set to '', which every policy reads the same as never set: '' is not
    // 'true', and nullif(..., '') turns it into null. set_config('role', ..., true) is SET LOCAL ROLE.
    if (ctx.citizenId || ctx.staff || ctx.publicDetails || ctx.publicOnly) {
      await tx`
        select set_config('app.citizen_id', ${ctx.citizenId ?? ""}, true),
               set_config('app.is_staff', ${ctx.staff ? "true" : ""}, true),
               set_config('app.public_details', ${ctx.publicDetails ? "true" : ""}, true)
               ${ctx.publicOnly ? tx`, set_config('role', 'app_public', true)` : tx``}
      `;
    }
    return fn(tx);
  }) as Promise<T>;
}
