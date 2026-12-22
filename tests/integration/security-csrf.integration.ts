import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_URL, ORIGIN, testIp } from "./security-helpers";

// Every route file under src/app/api that changes data, found by reading the folder, so a new
// route is checked from its first day without anybody adding it here.
function changingRoutes() {
  const root = join(process.cwd(), "src", "app", "api");
  const found: { path: string; method: string }[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/(^|[\\/])route\.tsx?$/.test(file)) continue;
    const path = `/api/${file.split(/[\\/]/).slice(0, -1).join("/")}`
      .replace("[provider]", "google")
      .replace(/\[\w+\]/g, randomUUID());
    const source = readFileSync(join(root, file), "utf8");
    for (const [, method] of source.matchAll(/export (?:const|async function|function) (POST|PUT|PATCH|DELETE)\b/g)) {
      found.push({ path, method });
    }
  }
  return found;
}

const send = async (path: string, method: string, headers: Record<string, string>) => {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Forwarded-For": testIp(), ...headers },
    body: "{}",
    redirect: "manual",
  });
  await res.text();
  return res.status;
};

test("every route that changes data refuses requests from another site", async () => {
  const routes = changingRoutes();
  assert.ok(routes.length >= 26, `the search found only ${routes.length} routes`);

  for (const { path, method } of routes) {
    const name = `${method} ${path}`;
    assert.equal(await send(path, method, { Origin: "https://evil.example" }), 403, `${name}: foreign Origin`);
    assert.equal(await send(path, method, {}), 403, `${name}: no Origin`);
    assert.equal(await send(path, method, { Origin: "null" }), 403, `${name}: Origin null`);
    assert.equal(
      await send(path, method, { Origin: ORIGIN, "Sec-Fetch-Site": "cross-site" }),
      403,
      `${name}: the browser says cross-site`
    );
    // The same request from our own page gets past the check, so the 403s above are its doing.
    // Not sent to /api/reports, which reads a form and not JSON.
    if (path !== "/api/reports") {
      assert.notEqual(await send(path, method, { Origin: ORIGIN }), 403, `${name}: our own page`);
    }
  }
});
