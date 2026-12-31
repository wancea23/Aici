import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Settings no other test would miss: the app works the same when one of them is wrong.

test("the local database listens only on this computer", () => {
  const ports = readFileSync("db/docker-compose.yml", "utf8").match(/".*:5432"/g);
  assert.deepEqual(ports, ['"127.0.0.1:5432:5432"']);
});

test("the setup commands in the README read .env by themselves", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  for (const name of ["db:init", "db:migrate", "staff:create"]) {
    assert.match(scripts[name], /--env-file(-if-exists)?=\.env /, name);
  }
});

test("git ignores database dumps, keys and .env files, but not the schema", () => {
  const files = ["dump.sql", "db/backup.sql", "server.pem", ".env", ".env.live", "db/init.sql", ".env.example"];
  const { stdout } = spawnSync("git", ["check-ignore", "--no-index", ...files], { encoding: "utf8" });
  assert.deepEqual(stdout.trim().split(/\r?\n/), ["dump.sql", "db/backup.sql", "server.pem", ".env", ".env.live"]);
});

test("Vercel installs exactly the versions in package-lock.json", () => {
  const { installCommand } = JSON.parse(readFileSync("vercel.json", "utf8")) as { installCommand: string };
  assert.match(installCommand, /npm ci$/);
  // Without the flag, onnxruntime-node downloads GPU libraries the app never uses.
  assert.match(installCommand, /^ONNXRUNTIME_NODE_INSTALL=skip /);
});
