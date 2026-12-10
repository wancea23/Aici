import { test } from "node:test";
import assert from "node:assert/strict";

// Two-step sign in: the TOTP math is checked against the test values printed in the standards
// themselves, so a mistake in any step (HMAC, byte order, truncation) fails here.
const loadTotp = () => import("../../src/server/security/totp");
const loadRecovery = () => import("../../src/server/security/recovery-codes");

// The key used by both RFCs: the ASCII text "12345678901234567890".
const RFC_KEY = Buffer.from("12345678901234567890", "ascii");

test("HOTP matches the RFC 4226 appendix D values", async () => {
  const { hotp } = await loadTotp();
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  expected.forEach((code, counter) => assert.equal(hotp(RFC_KEY, counter), code, `counter ${counter}`));
});

test("TOTP matches the RFC 6238 appendix B values (SHA-1, last 6 of the 8 digits)", async () => {
  const { hotp, timeStep } = await loadTotp();
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [seconds, eight] of vectors) {
    assert.equal(hotp(RFC_KEY, timeStep(seconds * 1000)), eight.slice(2), `T = ${seconds}`);
  }
});

test("base32 matches the RFC 4648 values and the QR key format", async () => {
  const { base32, groupedKey, newTotpSecret } = await loadTotp();
  const cases: [string, string][] = [
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ];
  for (const [plain, encoded] of cases) assert.equal(base32(Buffer.from(plain)), encoded);

  // 20 random bytes = 160 bits = 32 base32 characters, shown in 8 groups of 4
  const secret = newTotpSecret();
  assert.equal(secret.length, 20);
  assert.match(groupedKey(secret), /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
  assert.notDeepEqual(newTotpSecret(), secret);
});

test("a code is accepted one step early or late, never two, and returns its step", async () => {
  const { hotp, matchTotp, timeStep } = await loadTotp();
  const now = 1_700_000_000_000;
  const step = timeStep(now);

  assert.equal(matchTotp(RFC_KEY, hotp(RFC_KEY, step), now), step);
  assert.equal(matchTotp(RFC_KEY, hotp(RFC_KEY, step - 1), now), step - 1);
  assert.equal(matchTotp(RFC_KEY, hotp(RFC_KEY, step + 1), now), step + 1);
  assert.equal(matchTotp(RFC_KEY, hotp(RFC_KEY, step - 2), now), null);
  assert.equal(matchTotp(RFC_KEY, hotp(RFC_KEY, step + 2), now), null);

  // only exactly 6 digits get as far as the HMAC
  for (const bad of ["", "12345", "1234567", "12345a", " 123456", "١٢٣٤٥٦"]) {
    assert.equal(matchTotp(RFC_KEY, bad, now), null, JSON.stringify(bad));
  }
  // another key gives other codes
  assert.equal(matchTotp(Buffer.alloc(20, 7), hotp(RFC_KEY, step), now), null);
});

test("the QR text follows the otpauth Key URI format the apps read", async () => {
  const { totpUri, base32 } = await loadTotp();
  const uri = totpUri("Aici Primarie", "ana+test@primaria.md", RFC_KEY);
  assert.equal(
    uri,
    `otpauth://totp/Aici%20Primarie:ana%2Btest%40primaria.md?secret=${base32(RFC_KEY)}` +
      "&issuer=Aici%20Primarie&algorithm=SHA1&digits=6&period=30"
  );
});

test("recovery codes: 10 different ones, easy to copy, typed back in any form", async () => {
  const { newRecoveryCodes, looksLikeRecoveryCode, hashRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } =
    await loadRecovery();
  const codes = newRecoveryCodes();

  assert.equal(codes.length, RECOVERY_CODE_COUNT);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) {
    assert.match(code, /^[a-km-np-z2-9]{5}-[a-km-np-z2-9]{5}$/);
    assert.ok(!/[01ilo]/.test(code), "no characters that look alike");
    assert.ok(looksLikeRecoveryCode(code));
  }

  // what was printed and what gets typed back hash the same
  const [first] = codes;
  const typed = ` ${first.toUpperCase().replace("-", " ")} `;
  assert.equal(normalizeRecoveryCode(typed), first.replace("-", ""));
  assert.equal(hashRecoveryCode(typed), hashRecoveryCode(first));
  assert.match(hashRecoveryCode(first), /^[0-9a-f]{64}$/);

  // an app code never looks like a recovery code, and the other way round
  assert.equal(looksLikeRecoveryCode("123456"), false);
  assert.equal(looksLikeRecoveryCode("abcde-fghij"), false, "the i is not in the alphabet");
});
