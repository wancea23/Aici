import { test } from "node:test";
import assert from "node:assert/strict";
import nodemailer from "nodemailer";

process.env.SMTP_HOST = "mail.example.test";

test("a mail server that goes silent is given up on within seconds", async (t) => {
  let options: Record<string, unknown> = {};
  t.mock.method(nodemailer, "createTransport", (given: Record<string, unknown>) => {
    options = given;
    return { sendMail: async () => {} };
  });
  const { sendMail } = await import("../../src/server/mail");
  await sendMail({ to: "ana@example.test", subject: "x", text: "y" });

  for (const limit of ["connectionTimeout", "greetingTimeout", "socketTimeout"]) {
    assert.ok(Number(options[limit]) <= 20_000, `${limit} is ${options[limit]}`);
  }
});
