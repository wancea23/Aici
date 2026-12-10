// Initializes an empty PostgreSQL + PostGIS database from db/init.sql using postgres.js,
// so CI and local test setups do not depend on the psql CLI being installed.
import path from "node:path";
import sql from "@/server/db/owner";

async function main() {
  const url = process.env.DATABASE_URL ?? "";
  if (!url) throw new Error("DATABASE_URL must be set");
  if (/neon\.tech/i.test(url) && process.env.ALLOW_NON_LOCAL_DB !== "true") {
    throw new Error("Refusing to initialize a Neon database without ALLOW_NON_LOCAL_DB=true");
  }

  await sql.file(path.join(process.cwd(), "db", "init.sql"));
  console.log("Database schema initialized from db/init.sql.");
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
