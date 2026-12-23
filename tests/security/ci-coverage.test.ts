import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// `npm test` only takes *.test.ts. An integration file runs because a script names it and a CI
// step calls that script, so a new or renamed one would silently never run.
test("every integration test file is started by a CI step", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const patterns = Object.entries(scripts)
    .filter(([name]) => new RegExp(`^\\s*(- )?run: npm run ${name}\\s*$`, "m").test(ci))
    .flatMap(([, command]) => command.match(/tests\/[^\s"']+/g) ?? [])
    .map((glob) => new RegExp(`^${glob.replace(/[.\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`));
  assert.ok(patterns.length > 0);

  const files = readdirSync("tests/integration").filter((name) => name.endsWith(".integration.ts"));
  assert.ok(files.length > 0);
  const neverRun = files.filter((name) => !patterns.some((p) => p.test(`tests/integration/${name}`)));
  assert.deepEqual(neverRun, []);
});
