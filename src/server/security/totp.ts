import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { safeEqual } from "@/server/security/tokens";

// The 6 digit codes of an authenticator app (Microsoft Authenticator, Google Authenticator...),
// written out from the two standards: HOTP is RFC 4226, TOTP (RFC 6238) is HOTP with the clock
// as the counter. The settings every app understands: SHA-1, 6 digits, a new code every 30 s.
export const PERIOD_SEC = 30;
const DIGITS = 6;

// 160 random bits, the key length RFC 4226 recommends.
export function newTotpSecret() {
  return randomBytes(20);
}

// Apps take the key in base32 (RFC 4648): every 5 bits become one of these 32 characters.
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Uint8Array) {
  let out = "";
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

// The key in groups of four, for typing it into the app by hand when the QR code won't scan.
export function groupedKey(secret: Uint8Array) {
  return base32(secret).match(/.{1,4}/g)!.join(" ");
}

// RFC 4226: HMAC-SHA1 of the counter, then 4 bytes picked by the last 4 bits of the hash,
// read as a number and cut to its last 6 digits.
export function hotp(secret: Uint8Array, counter: number) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hash = createHmac("sha1", secret).update(message).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const number = hash.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** DIGITS).padStart(DIGITS, "0");
}

// The counter of TOTP: how many 30 second steps have passed since 1 January 1970.
export function timeStep(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000 / PERIOD_SEC);
}

// Accepts the code of the current step and of the steps just before and after, for a phone
// clock that is a little off. Returns the step that matched, so the caller can refuse the same
// code a second time (RFC 6238, section 5.2), or null. All three are always compared.
export function matchTotp(secret: Uint8Array, code: string, nowMs = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = timeStep(nowMs);
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    if (safeEqual(hotp(secret, step), code)) matched = step;
  }
  return matched;
}

// What the QR code holds. The app shows the issuer and the account to label the entry.
export function totpUri(issuer: string, account: string, secret: Uint8Array) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = [
    `secret=${base32(secret)}`,
    `issuer=${encodeURIComponent(issuer)}`,
    "algorithm=SHA1",
    `digits=${DIGITS}`,
    `period=${PERIOD_SEC}`,
  ].join("&");
  return `otpauth://totp/${label}?${query}`;
}
