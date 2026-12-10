import "server-only";
import { randomInt } from "node:crypto";
import { sha256 } from "@/server/security/tokens";

// One-time backup codes, for when the phone with the authenticator app is lost. The alphabet
// leaves out characters that get mixed up when copied from paper (0/o, 1/l/i): 31 symbols,
// 10 per code, about 50 random bits each.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const LENGTH = 10;
export const RECOVERY_CODE_COUNT = 10;

function oneCode() {
  let code = "";
  for (let i = 0; i < LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export function newRecoveryCodes() {
  return Array.from({ length: RECOVERY_CODE_COUNT }, oneCode);
}

// Case, spaces and the dash in the middle don't matter when a code is typed back.
export function normalizeRecoveryCode(input: string) {
  return input.toLowerCase().replace(/[\s-]/g, "");
}

export function looksLikeRecoveryCode(input: string) {
  return new RegExp(`^[${ALPHABET}]{${LENGTH}}$`).test(normalizeRecoveryCode(input));
}

// The database keeps only hashes, like for session tokens: a leaked row holds no usable code.
export function hashRecoveryCode(input: string) {
  return sha256(normalizeRecoveryCode(input));
}
