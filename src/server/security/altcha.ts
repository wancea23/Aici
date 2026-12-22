import "server-only";
import { createChallenge, randomInt, verifySolution, type Payload } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { serverEnv } from "@/server/env";
import { hit, rules } from "@/server/security/rate-limit";
import { sha256 } from "@/server/security/tokens";

// Proof of work instead of a third party captcha: nothing about the visitor leaves our server.
export function newChallenge() {
  return createChallenge({
    algorithm: "PBKDF2/SHA-256",
    cost: 5000,
    counter: randomInt(5000, 10000),
    deriveKey,
    hmacSignatureSecret: serverEnv().ALTCHA_HMAC_KEY,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
}

// The widget sends base64 JSON holding the signed challenge and the counter it found.
export async function verifyAltcha(payload: unknown): Promise<boolean> {
  if (typeof payload !== "string" || payload.length > 4096) return false;

  let data: Payload;
  try {
    data = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch {
    return false;
  }

  const signature = data?.challenge?.signature;
  if (typeof signature !== "string" || !data.solution) return false;

  try {
    const result = await verifySolution({
      challenge: data.challenge,
      solution: data.solution,
      deriveKey,
      hmacSignatureSecret: serverEnv().ALTCHA_HMAC_KEY,
    });
    if (!result.verified || result.expired) return false;
  } catch {
    return false;
  }

  // One solved puzzle works once. Kept in the database, not in memory: on Vercel the next request
  // may land on another copy of the server, which wouldn't know the puzzle was already used.
  return !(await hit(rules.altchaUsed, sha256(signature.toLowerCase()))).blocked;
}
