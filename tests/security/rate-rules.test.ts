import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/aici";

const MIN = 60;
const HOUR = 60 * MIN;

// The whole table, written out a second time on purpose. Whoever changes a limit changes it here
// too, so it is seen in the review and never happens by accident.
test("every rate limit has the value that was agreed on", async () => {
  const { rules } = await import("../../src/server/security/rate-limit");
  assert.deepEqual(rules, {
    loginIp: { name: "login-ip", windowSec: 15 * MIN, max: 50, challengeAfter: 20 },
    loginAccount: { name: "login-account", windowSec: HOUR, max: 100, challengeAfter: 10 },
    loginPair: { name: "login-pair", windowSec: HOUR, max: 50, backoffAfter: 5 },
    password: { name: "password", windowSec: 15 * MIN, max: 20, backoffAfter: 3 },
    tokenIp: { name: "token-ip", windowSec: 15 * MIN, max: 30 },
    reportIp: { name: "report-ip", windowSec: HOUR, max: 300 },
    reportAccount: { name: "report-account", windowSec: HOUR, max: 20 },
    reportAnonIp: { name: "report-anon-ip", windowSec: HOUR, max: 300, challengeAfter: 10 },
    nearbyIp: { name: "nearby-ip", windowSec: HOUR, max: 600 },
    registerIp: { name: "register-ip", windowSec: HOUR, max: 20 },
    registerEmail: { name: "register-email", windowSec: HOUR, max: 5 },
    resetIp: { name: "reset-ip", windowSec: HOUR, max: 20 },
    resetEmail: { name: "reset-email", windowSec: HOUR, max: 3 },
    statusMail: { name: "status-mail", windowSec: HOUR, max: 10 },
    citizenLoginIp: { name: "citizen-login-ip", windowSec: 15 * MIN, max: 50, challengeAfter: 20 },
    citizenLoginAccount: { name: "citizen-login-account", windowSec: HOUR, max: 100, challengeAfter: 10 },
    citizenLoginPair: { name: "citizen-login-pair", windowSec: HOUR, max: 50, backoffAfter: 5 },
    citizenExport: { name: "citizen-export", windowSec: HOUR, max: 5 },
    citizenDelete: { name: "citizen-delete", windowSec: 15 * MIN, max: 10, backoffAfter: 3 },
    twoFactorLogin: { name: "2fa-login", windowSec: HOUR, max: 10, backoffAfter: 3 },
    twoFactorManage: { name: "2fa-manage", windowSec: 15 * MIN, max: 10, backoffAfter: 3 },
    oauthStartIp: { name: "oauth-start-ip", windowSec: 15 * MIN, max: 60 },
    oauthLink: { name: "oauth-link", windowSec: 15 * MIN, max: 10, backoffAfter: 3 },
    altchaUsed: { name: "altcha-used", windowSec: 15 * MIN, max: 1 },
  });
});
