import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { operationRateLimit, ipIdentity, ensureRateLimitIndexes } from "../src/middlewares/operationRateLimit";
import { validateFileContent, isSafeUploadPath } from "../src/utils/uploadValidation";
import { parsePrivateAttachment } from "../src/utils/privateAttachment";
import { trackedUpload, UploadBudgetExceeded, UploadNotStarted } from "../src/services/utilitaires/uploadBudget";

const owner = "507f1f77bcf86cd799439011";
const other = "507f1f77bcf86cd799439012";
const reference = `cabunets-private:reclamations/${owner}/12345678-1234-4123-8123-123456789abc.png`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aVQAAAAASUVORK5CYII=", "base64");

test("formats, chemins et références privées rejettent les fichiers trompeurs", () => {
  assert.equal(validateFileContent(png, "image.png", "image/png"), "image/png");
  for (const [bytes, name, mime] of [
    [png, "../image.png", "image/png"], [png, "image.php.png", "image/png"],
    [png, "image.png", "text/html"], [png.subarray(0, 12), "image.png", "image/png"],
    [Buffer.from("<svg></svg>"), "image.svg", "image/svg+xml"],
    [Buffer.from("<html>test</html>"), "image.png", "image/png"],
    [Buffer.from("%PDF-1.7\n/JavaScript\n%%EOF"), "file.pdf", "application/pdf"],
    [Buffer.from("PK\x03\x04"), "file.zip", "application/zip"],
    [Buffer.alloc(0), "image.png", "image/png"],
  ] as const) assert.equal(validateFileContent(bytes, name, mime), null);
  assert.equal(isSafeUploadPath("users/../other"), false);
  assert.equal(parsePrivateAttachment(reference)?.ownerId, owner);
  assert.equal(parsePrivateAttachment(reference.replace(owner, "../other")), null);
  assert.equal(parsePrivateAttachment(reference + "?token=x"), null);
});

test("les fenêtres de limitation résistent aux en-têtes proxy falsifiés et se réinitialisent", async t => {
  process.env.JWT_SECRET = "local-test-only";
  let now = 10000, unavailable = false;
  const counters = new Map<string, number>();
  const app = express();
  app.use(operationRateLimit({
    operation: "test", limitEnv: "RATE_TEST_UNUSED", defaultLimit: 2, windowMs: 10000,
    identity: ipIdentity, now: () => now,
    increment: async key => {
      if (unavailable) throw Error("unavailable");
      const count = (counters.get(key) ?? 0) + 1;
      counters.set(key, count);
      return count;
    },
  }));
  app.get("/", (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const results = await Promise.all([1, 2, 3].map(n => fetch(url, { headers: { "X-Forwarded-For": `192.0.2.${n}` } })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 429]);
  assert.ok(results.find(r => r.status === 429)?.headers.get("retry-after"));
  now = 20000;
  assert.equal((await fetch(url)).status, 200);
  unavailable = true;
  assert.equal((await fetch(url)).status, 503);
});

test("une limitation financière ne déclenche aucune opération et permet la reprise de la même référence", async t => {
  process.env.JWT_SECRET = "local-test-only";
  let now = 10000, starts = 0;
  const counters = new Map<string, number>();
  const attempts = new Set<string>();
  const app = express();
  app.use(operationRateLimit({
    operation: "financial-test", limitEnv: "RATE_TEST_UNUSED", defaultLimit: 1, windowMs: 10000,
    identity: ipIdentity, now: () => now,
    increment: async key => { const count = (counters.get(key) ?? 0) + 1; counters.set(key, count); return count; },
  }));
  app.post("/", (req, res) => {
    const key = req.get("Idempotency-Key")!;
    if (!attempts.has(key)) { attempts.add(key); starts++; }
    res.json({ accepted: true });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send = () => fetch(`http://127.0.0.1:${address.port}`, {
    method: "POST", headers: { "Idempotency-Key": "local-attempt-reference" },
  });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
  assert.equal(starts, 1);
  now = 20000;
  assert.equal((await send()).status, 200);
  assert.equal(starts, 1);
});

test("compteurs partagés et budgets concurrents restent bornés", { timeout: 120000 }, async () => {
  process.env.JWT_SECRET = "local-test-only";
  const oldCap = process.env.UPLOAD_TRACKED_BYTES_PER_USER;
  process.env.UPLOAD_TRACKED_BYTES_PER_USER = "1024";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  try {
    await mongoose.connect(repl.getUri("cabunets_hardening_test"));
    await ensureRateLimitIndexes();
    const app = express();
    app.use(operationRateLimit({
      operation: "shared-test", limitEnv: "RATE_TEST_UNUSED", defaultLimit: 2, windowMs: 60000, identity: ipIdentity,
    }));
    app.get("/", (_req, res) => res.sendStatus(200));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const results = await Promise.all(Array.from({ length: 4 }, () => fetch(`http://127.0.0.1:${address.port}`)));
      assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 429, 429]);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    let uploads = 0;
    const results = await Promise.allSettled(Array.from({ length: 4 }, () =>
      trackedUpload(owner, 512, async () => { uploads++; return "local-reference"; })));
    assert.equal(uploads, 2);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 2);
    assert.ok(results.filter(r => r.status === "rejected").every(r => r.reason instanceof UploadBudgetExceeded));
    await assert.rejects(trackedUpload(other, 100, async () => { throw Error("uncertain"); }));
    const record = await mongoose.connection.db!.collection("upload_records").findOne({ ownerId: other });
    assert.equal(record?.state, "unknown");
    await assert.rejects(trackedUpload(owner, 1, async () => { throw new UploadNotStarted(); }));
    const budget = await mongoose.connection.db!.collection("upload_budgets").findOne({ _id: owner } as never);
    assert.equal(budget?.bytes, 1024);
  } finally {
    await mongoose.disconnect();
    await repl.stop();
    if (oldCap === undefined) delete process.env.UPLOAD_TRACKED_BYTES_PER_USER;
    else process.env.UPLOAD_TRACKED_BYTES_PER_USER = oldCap;
  }
});

test("le stockage privé exige un bucket réellement privé et des liens temporaires", async t => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "local-test-only";
  process.env.SUPABASE_PRIVATE_BUCKET = "private-test";
  const { supabase } = await import("../src/config/supabase");
  const { privateAttachmentService } = await import("../src/services/utilitaires/privateAttachmentService");
  let isPublic = true, uploads = 0, expires = 0;
  t.mock.method(supabase.storage, "getBucket", (async () => ({ data: { public: isPublic }, error: null })) as never);
  t.mock.method(supabase.storage, "from", (() => ({
    upload: async () => { uploads++; return { error: null }; },
    createSignedUrl: async (_path: string, seconds: number) => {
      expires = seconds; return { data: { signedUrl: "https://example.invalid/temporary" }, error: null };
    },
  })) as never);
  const file = { buffer: png, originalname: "image.png", mimetype: "image/png" } as Express.Multer.File;
  await assert.rejects(privateAttachmentService.upload(owner, file), UploadNotStarted);
  assert.equal(uploads, 0);
  isPublic = false;
  const ref = await privateAttachmentService.upload(owner, file);
  const parsed = parsePrivateAttachment(ref);
  assert.equal(parsed?.ownerId, owner);
  assert.equal(uploads, 1);
  assert.equal(await privateAttachmentService.signedUrl(parsed!.path), "https://example.invalid/temporary");
  assert.equal(expires, 120);
});
