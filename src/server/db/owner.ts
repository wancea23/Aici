import postgres from "postgres";
import { poolOptions } from "@/server/db/options";

const url = process.env.DATABASE_URL!;

const globalForDb = globalThis as unknown as { sql?: ReturnType<typeof postgres> };

const sql = globalForDb.sql ?? postgres(url, poolOptions(url));

// In production too: pages and API routes are built apart, and each part opened its own pool.
globalForDb.sql = sql;

export default sql;

// The pool, or a transaction opened on it: for functions that are called with either.
export type Db = typeof sql | postgres.TransactionSql;
