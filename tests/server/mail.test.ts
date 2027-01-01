import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import nodemailer from "nodemailer";

process.env.SMTP_HOST = "smtp.example.test";
process.env.MAIL_FROM = "aici@example.test";

// What nodemailer throws: the answer of the mail server is in the message and in more fields.
const refused = (text: string, fields: object) => Object.assign(new Error(text), { response: text, rejected: ["ana@example.test"] }, fields);

test("a mail that can't be sent is reported with its code, without the address", async (t) => {
  let problem: unknown;
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail: async () => { throw problem; } }));
  const { sendMail } = await import("../../src/server/mail");

  for (const [error, expected] of [
    [refused("550 <ana@example.test>: Recipient address rejected", { code: "EENVELOPE", command: "RCPT TO", responseCode: 550 }), "EENVELOPE RCPT TO 550"],
    [refused("Invalid login: 535 ana@example.test", { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 }), "EAUTH AUTH PLAIN 535"],
    [refused("connect ETIMEDOUT for ana@example.test", { code: "ETIMEDOUT", command: "CONN" }), "ETIMEDOUT CONN"],
    [refused("something else about ana@example.test", {}), "no code"],
  ] as const) {
    problem = error;
    const thrown = await sendMail({ to: "ana@example.test", subject: "x", text: "y" }).then(() => null, (err: unknown) => err);
    assert.ok(thrown instanceof Error);
    assert.equal(thrown.message, `mail not sent: ${expected}`);
    assert.ok(!inspect(thrown).includes("ana@example.test"), "nor anywhere else in what console.error prints");
  }
});
