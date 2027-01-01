import type postgres from "postgres";

// Connection settings shared by both pools (owner.ts and app.ts), so they can't drift apart.
export function poolOptions(url: string): postgres.Options<Record<string, postgres.PostgresType>> {
  // Cloud providers require TLS. Local Docker does not.
  const useSsl = /sslmode=require|neon\.tech|supabase/.test(url);

  // A pooled address (Neon's "-pooler" host, Supabase's pooler, PgBouncer) shares one database
  // connection between many clients, and older poolers lose prepared statements on the way.
  const pooled = /-pooler\.|pooler\.supabase|pgbouncer=true/.test(url);

  return {
    // Per server instance. On Vercel every instance has its own pool, so this times the number
    // of instances is what the database sees: keep it small there and use the pooled address.
    max: Number(process.env.DB_POOL_MAX) || 10,
    // An idle serverless instance shouldn't keep connections open that the database counts
    // against its limit. Long-lived connections are renewed now and then.
    idle_timeout: 20,
    max_lifetime: 60 * 30,
    connect_timeout: 10,
    // Without these a database that takes the question but never answers (a lost network, a table
    // locked by a migration) leaves people waiting on an empty page for minutes. After 8 seconds
    // the query is cancelled and they get the usual error. No answer to the cancel either: that
    // connection is closed. queue_timeout is for the wait for a connection. It is longer than
    // connect_timeout, or a database that wakes up slowly would be given up on too early.
    query_timeout: 8,
    cancel_timeout: 2,
    queue_timeout: 11,
    // The wait before connecting again grows after each failed try. Without this limit of 1 second
    // it grew to 20, and people still got the error that long after the database was back.
    backoff: (tries) => Math.min(3 ** tries / 100, 1),
    // "require" only encrypts and accepts any certificate, so someone between Vercel and Neon
    // could pose as the database. "verify-full" also checks the certificate and the host name.
    // Neon's certificate is public (Let's Encrypt); other providers may need their own file first.
    ssl: /neon\.tech/.test(url) ? "verify-full" : useSsl ? "require" : undefined,
    // Without prepared statements every query with a parameter costs two trips to the database
    // (one to ask the parameter types, one to run it) and can't be sent together with the next.
    // On by default for a direct address, off for a pooled one; DB_PREPARE=true/false decides.
    prepare: process.env.DB_PREPARE ? process.env.DB_PREPARE === "true" : !pooled,
    // Postgres notices like "already exists, skipping" are not errors, keep them out of the console.
    onnotice: () => {},
  };
}
