import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

// Fixed secrets for the tests, set before any module reads them.
const PEPPER = "11".repeat(32);
const DATA_KEY = "22".repeat(32);
process.env.STAFF_PASSWORD_PEPPER = PEPPER;
process.env.DATA_ENCRYPTION_KEY = DATA_KEY;
process.env.ALTCHA_HMAC_KEY = "33".repeat(32);

const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text);

test("the stored password hash can't be checked without the pepper", async () => {
  const { hashPassword, verifyPassword } = await import("../../src/server/security/password");
  const password = "cal verde pe perete";
  const stored = await hashPassword(password);

  // what an attacker with the table but not the .env file would try
  assert.equal(await verify(stored, password), false, "the hash is of the bare password, the pepper is gone");
  // and what it has to be: Argon2 over HMAC(pepper, password)
  const peppered = hmac(Buffer.from(PEPPER, "hex"), password).digest("base64");
  assert.equal(await verify(stored, peppered), true);
  assert.equal(await verifyPassword(await hash(password), password), false, "an unpeppered hash opens nothing");
});

test("emails and social ids are indexed with a key made from DATA_ENCRYPTION_KEY", async () => {
  const { emailIndex, providerIndex } = await import("../../src/server/security/crypto");
  const derived = (label: string) => Buffer.from(hkdfSync("sha256", Buffer.from(DATA_KEY, "hex"), Buffer.alloc(0), label, 32));
  // Pinned on purpose: any other key or a plain hash can be matched against a list of known
  // addresses, and would also stop finding every account that already exists.
  assert.equal(emailIndex("Ion@Mail.md"), hmac(derived("aici email index"), "ion@mail.md").digest("hex"));
  assert.equal(providerIndex("google", "123"), hmac(derived("aici provider index"), "google:123").digest("hex"));
});

test("a leaked password is refused with its own message", async () => {
  const { createHash } = await import("node:crypto");
  const { validateNewPassword } = await import("../../src/server/security/password");
  const password = "cal verde pe perete";
  const suffix = createHash("sha1").update(password).digest("hex").toUpperCase().slice(5);
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(`${suffix}:12`);
    assert.match((await validateNewPassword(password))!, /scurgeri de date/);
    globalThis.fetch = async () => new Response("0000:0");
    assert.equal(await validateNewPassword(password), null);
  } finally {
    globalThis.fetch = real;
  }
});

test("the server refuses to run with a missing or short secret", async () => {
  // a fresh process, since the checked values are kept
  const { spawnSync } = await import("node:child_process");
  const run = (env: Record<string, string>) =>
    spawnSync(
      process.execPath,
      ["--conditions=react-server", "--import", "tsx", "-e", 'import("./src/server/env.ts").then((m) => { (m.serverEnv ?? m.default.serverEnv)(); console.log("started"); }, () => process.exit(3))'],
      { env: { ...process.env, ...env }, encoding: "utf8" }
    );
  assert.match(run({}).stdout, /started/);
  for (const bad of ["", "00", "z".repeat(64)]) {
    const res = run({ DATA_ENCRYPTION_KEY: bad });
    assert.ok(!res.stdout.includes("started"), `DATA_ENCRYPTION_KEY=${JSON.stringify(bad)}`);
    assert.match(res.stderr, /DATA_ENCRYPTION_KEY/);
  }
});

test("a missing pepper is an error and not a wrong password", async () => {
  const { spawnSync } = await import("node:child_process");
  const res = spawnSync(
    process.execPath,
    ["--conditions=react-server", "--import", "tsx", "-e", 'import("./src/server/security/password.ts").then((m) => (m.verifyPassword ?? m.default.verifyPassword)("x", "y")).then((ok) => console.log("answer", ok), (err) => console.error(err.message))'],
    { env: { ...process.env, STAFF_PASSWORD_PEPPER: "" }, encoding: "utf8" }
  );
  assert.doesNotMatch(res.stdout, /answer/);
  assert.match(res.stderr, /STAFF_PASSWORD_PEPPER/);
});

test("a database error is logged without its query and without the values in it", async () => {
  const { describeError } = await import("../../src/server/http/incident");
  const err = Object.assign(new Error("boom"), {
    query: "select * from citizen_users where email = 'ion@mail.md'",
    parameters: ["ana@mail.md"],
    detail: "Key (email)=(dan@mail.md) already exists.",
  });
  assert.doesNotMatch(describeError(err), /citizen_users|@mail\.md/);
});
