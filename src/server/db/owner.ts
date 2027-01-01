import postgres from "postgres";
import { poolOptions } from "@/server/db/options";

const url = process.env.DATABASE_URL!;

const globalForDb = globalThis as unknown as { sql?: ReturnType<typeof postgres> };

const sql = globalForDb.sql ?? postgres(url, poolOptions(url));

if (process.env.NODE_ENV !== "production") {
  globalForDb.sql = sql;
}

export default sql;

// The pool, or a transaction opened on it: for functions that are called with either.
export type Db = typeof sql | postgres.TransactionSql;
