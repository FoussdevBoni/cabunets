import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import nodemailer from "nodemailer";

test("les transports email restent simulés et les codes utilisent texte et HTML", async t => {
  const names = ["RESEND_API_KEY", "RESEND_FROM", "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_SECURE"] as const;
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => { for (const name of names) {
    if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
  } });
  const { emailService } = await import("../src/services/utilitaires/emailService");
  const { smtpService } = await import("../src/services/providers/smtpService");
  let post: unknown[] = [], mail: unknown, transport: unknown, fail = false, failSmtp = false;
  t.mock.method(axios, "post", async (...args: unknown[]) => {
    if (fail) throw Error("provider failure");
    post = args; return { status: 200 };
  });
  t.mock.method(nodemailer, "createTransport", ((options: unknown) => {
    transport = options;
    return {
    sendMail: async (options: unknown) => { if (failSmtp) throw Error("SMTP unavailable"); mail = options; }
  }; }) as never);
  process.env.RESEND_API_KEY = "local-test-only";
  await emailService.sendConfirmationOtp("buyer@example.test", "123456");
  const [, body, options] = post as [string, { to: string[]; text: string; html: string }, { timeout: number; maxRedirects: number }];
  assert.deepEqual(body.to, ["buyer@example.test"]);
  assert.match(body.text, /123456/); assert.match(body.html, /123456/);
  assert.equal(options.timeout, 10000); assert.equal(options.maxRedirects, 0);
  delete process.env.RESEND_API_KEY;
  process.env.SMTP_HOST = "localhost"; process.env.SMTP_SECURE = "true";
  await emailService.sendPasswordResetOtp("buyer@example.test", "654321");
  const sent = mail as { to: string; text: string; html: string };
  assert.equal(sent.to, "buyer@example.test"); assert.match(sent.text, /654321/); assert.match(sent.html, /654321/);
  const config = transport as { secure: boolean; connectionTimeout: number; greetingTimeout: number; socketTimeout: number };
  assert.equal(config.secure, true);
  assert.equal(config.connectionTimeout, 10000); assert.equal(config.greetingTimeout, 10000); assert.equal(config.socketTimeout, 15000);
  await smtpService.send({ to: "buyer@example.test", subject: "Test", html: '<img src="file:///test">', text: "Test" });
  assert.equal("attachments" in (mail as object), false);
  failSmtp = true;
  await assert.rejects(emailService.sendPasswordResetOtp("buyer@example.test", "654321"), /SMTP unavailable/);
  fail = true;
  process.env.RESEND_API_KEY = "local-test-only";
  t.mock.method(console, "error", () => {});
  await assert.rejects(emailService.sendPasswordResetOtp("buyer@example.test", "654321"), /indisponible/);
});
