import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import multer from "multer";
import axios from "axios";
import { execFile } from "child_process";
import { promisify } from "util";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { boundedUploadStorage } from "../src/middlewares/boundedUploadStorage";
import { uploadConcurrency, uploadWork, operationRateLimit } from "../src/middlewares/operationRateLimit";
import {
  classifyStoredReference, classifyUploadObservation, openDiagnosticCursor, privateMigrationPlan, sealDiagnosticCursor,
} from "../src/utils/uploadDiagnostics";
import { cabupayWhatsappService } from "../src/services/providers/cabupayWhatsappService";
import { apiErrorHandler } from "../src/middlewares/apiErrorHandler";
import { trackedUpload, UploadNotStarted } from "../src/services/utilitaires/uploadBudget";
import { createHash } from "crypto";

const execFileAsync = promisify(execFile);
const listen = async (app: express.Express) => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: "http://127.0.0.1:" + address.port };
};
const close = (server: ReturnType<express.Express["listen"]>) =>
  new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });

test("curseurs scellés, objets partagés et plan de migration sans écriture", () => {
  const key = "test-only-diagnostic-key-0123456789abcdef";
  const cursor = { phase: "objects" as const, after: "private/path" };
  const sealed = sealDiagnosticCursor(cursor, key, "scope");
  assert.deepEqual(openDiagnosticCursor(sealed, key, "scope"), cursor);
  assert.throws(() => openDiagnosticCursor(sealed, key, "other-scope"));
  assert.throws(() => openDiagnosticCursor(sealed, key + "x", "scope"));
  assert.equal(classifyUploadObservation("unknown", "absent", 0), "in-flight-or-uncertain");
  assert.equal(classifyUploadObservation("uploaded", "present", 2), "shared");
  assert.equal(classifyUploadObservation("uploaded", "absent", 1), "linked-object-missing");
  assert.equal(classifyStoredReference("https://storage.test/storage/v1/object/public/uploads/a", "https://storage.test"), "supabase-public");
  const plan = { category: "supabase-public", ownerVerified: true, sourceVerified: true,
    backupVerified: true, privateCopyVerified: true, sharedCommercial: true };
  assert.equal(privateMigrationPlan(plan), "update-private-reference-preserve-public");
  assert.equal(privateMigrationPlan({ ...plan, backupVerified: false }), "verify-before-copy");
  assert.equal(privateMigrationPlan({ ...plan, privateCopyVerified: false }), "copy-and-verify-in-private-storage");
  assert.equal(privateMigrationPlan({ ...plan, sharedCommercial: false }), "update-private-reference-then-review-public-access");
});

test("la procédure de copie simulée conserve la source et permet la reprise", () => {
  const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const publicObjects = new Map([["source", Buffer.from("fixture privée partagée")]]);
  const privateObjects = new Map<string, Buffer>();
  const references = new Map([["private-resource", "source"], ["commercial-resource", "source"]]);
  const backup = new Map(references);
  const source = publicObjects.get("source")!;
  const plan = { category: "supabase-public", ownerVerified: true, sourceVerified: true,
    backupVerified: true, privateCopyVerified: false, sharedCommercial: true };
  assert.equal(privateMigrationPlan(plan), "copy-and-verify-in-private-storage");
  privateObjects.set("copy", Buffer.from(source));
  assert.equal(hash(privateObjects.get("copy")!), hash(source));
  assert.equal(privateMigrationPlan({ ...plan, privateCopyVerified: true }), "update-private-reference-preserve-public");
  references.set("private-resource", "copy");
  assert.equal(references.get("commercial-resource"), "source");
  assert.ok(publicObjects.has("source"));
  // Simulated rollback restores the previous reference without deleting the source.
  references.set("private-resource", backup.get("private-resource")!);
  assert.deepEqual(references, backup);
});

test("la limite multipart agrégée rejette plusieurs petits fichiers", async () => {
  const app = express();
  app.post("/", multer({ storage: boundedUploadStorage(3) }).array("files", 5), (_req, res) => res.sendStatus(200));
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.sendStatus(err instanceof multer.MulterError ? 400 : 500));
  const { server, url } = await listen(app);
  try {
    const form = new FormData();
    form.append("files", new Blob(["ab"]), "a.png");
    form.append("files", new Blob(["cd"]), "b.png");
    assert.equal((await fetch(url, { method: "POST", body: form })).status, 400);
  } finally { await close(server); }
});

test("une déconnexion ne libère pas un upload dont le fournisseur travaille encore", async () => {
  const previous = process.env.UPLOAD_CONCURRENT_REQUESTS;
  process.env.UPLOAD_CONCURRENT_REQUESTS = "1";
  let start!: () => void, release!: () => void, finished!: () => void;
  const started = new Promise<void>(r => { start = r; });
  const pending = new Promise<void>(r => { release = r; });
  const completed = new Promise<void>(r => { finished = r; });
  const app = express();
  app.post("/", uploadConcurrency, uploadWork(async (_req, res) => {
    start(); await pending; res.end(); finished();
  }));
  const { server, url } = await listen(app);
  try {
    const abort = new AbortController();
    const first = fetch(url, { method: "POST", signal: abort.signal }).catch(() => null);
    await started;
    abort.abort();
    await first;
    assert.equal((await fetch(url, { method: "POST" })).status, 503);
    release(); await completed;
  } finally {
    release(); await close(server);
    if (previous === undefined) delete process.env.UPLOAD_CONCURRENT_REQUESTS;
    else process.env.UPLOAD_CONCURRENT_REQUESTS = previous;
  }
});

test("une indisponibilité du limiteur autorise une reprise avec la même référence", async () => {
  let unavailable = true, started = 0;
  const seen = new Set<string>();
  const app = express();
  app.use(operationRateLimit({ operation: "test", limitEnv: "RATE_TEST_UNUSED", defaultLimit: 5,
    windowMs: 60000, identity: () => "global", global: true,
    increment: async () => { if (unavailable) throw Error("unavailable"); return 1; } }));
  app.post("/", (req, res) => {
    const key = req.get("Idempotency-Key")!;
    if (!seen.has(key)) { seen.add(key); started++; }
    res.sendStatus(200);
  });
  const { server, url } = await listen(app);
  try {
    const send = () => fetch(url, { method: "POST", headers: { "Idempotency-Key": "fixture" } });
    assert.equal((await send()).status, 503); assert.equal(started, 0);
    unavailable = false;
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 200); assert.equal(started, 1);
  } finally { await close(server); }
});

test("erreurs imbriquées du fournisseur et réponses publiques sans marqueur sensible", async t => {
  const marker = "SENSITIVE_FIXTURE_DO_NOT_LOG";
  process.env.CABUPAY_URL = "https://example.invalid";
  process.env.INTERNAL_SHARED_SECRET = "local-test-only";
  const logs: unknown[][] = [];
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, (...args: unknown[]) => { logs.push(args); });
  t.mock.method(axios, "post", async () => { throw { response: { data: { token: marker } }, config: { headers: { Authorization: marker } }, message: marker }; });
  await assert.rejects(cabupayWhatsappService.notifyAnnonce({ whatsappNumber: marker, title: marker, body: marker }));
  const app = express();
  app.get("/", (_req, _res, next) => next(Object.assign(Error(marker), { name: marker, config: { token: marker } })));
  app.use(apiErrorHandler);
  const { server, url } = await listen(app);
  try {
    const response = await fetch(url);
    assert.equal(response.status, 500);
    assert.ok(!(await response.text()).includes(marker));
    assert.ok(!JSON.stringify(logs).includes(marker));
  } finally { await close(server); }
});

test("compteurs saturés et réservations incertaines restent atomiques", { timeout: 120000 }, async () => {
  const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 90000 } });
  const previous = process.env.UPLOAD_TRACKED_BYTES_PER_USER;
  process.env.UPLOAD_TRACKED_BYTES_PER_USER = "1024";
  try {
    await mongoose.connect(mongo.getUri("hardening_fixture"));
    const app = express();
    app.use(operationRateLimit({ operation: "global-fixture", global: true, identity: () => "",
      limitEnv: "RATE_TEST_UNUSED", defaultLimit: 2, windowMs: 600000 }));
    app.use(operationRateLimit({ operation: "identity-fixture", global: true, identity: () => "",
      limitEnv: "RATE_TEST_UNUSED", defaultLimit: 10, windowMs: 600000 }));
    app.get("/", (_req, res) => res.sendStatus(200));
    const { server, url } = await listen(app);
    try {
      const results = await Promise.all(Array.from({ length: 8 }, () => fetch(url)));
      assert.equal(results.filter(r => r.status === 200).length, 2);
      assert.equal(results.filter(r => r.status === 429).length, 6);
      const counters = await mongoose.connection.db!.collection("operation_rate_limits").find({}).toArray();
      assert.equal(counters.find(c => String(c._id).startsWith("global-fixture:"))?.count, 3);
      assert.equal(counters.filter(c => String(c._id).startsWith("identity-fixture:")).length, 1);
    } finally { await close(server); }
    const owner = "fixture-owner";
    const attempts = await Promise.allSettled(Array.from({ length: 4 }, () =>
      trackedUpload(owner, 256, async () => { throw Error("response lost"); },
        id => ({ bucket: "private-test", path: "fixture/" + id }))));
    assert.equal(attempts.filter(a => a.status === "rejected").length, 4);
    await assert.rejects(trackedUpload("other", 100, async () => { throw new UploadNotStarted(); }));
    const budgets = mongoose.connection.db!.collection("upload_budgets");
    assert.equal((await budgets.findOne({ _id: owner } as never))?.bytes, 1024);
    assert.equal((await budgets.findOne({ _id: "other" } as never))?.bytes, 0);
    const records = await mongoose.connection.db!.collection("upload_records").find({ ownerId: owner }).toArray();
    assert.ok(records.every(r => r.state === "unknown" && r.target?.path));
  } finally {
    await mongoose.disconnect(); await mongo.stop();
    if (previous === undefined) delete process.env.UPLOAD_TRACKED_BYTES_PER_USER;
    else process.env.UPLOAD_TRACKED_BYTES_PER_USER = previous;
  }
});

test("diagnostic paginé et migration simulée restent en lecture seule", { timeout: 120000 }, async () => {
  const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 90000 } });
  const uri = mongo.getUri("diagnostic_fixture");
  const owner = "507f1f77bcf86cd799439011";
  const path = "reclamations/" + owner + "/12345678-1234-4123-8123-123456789abc.png";
  const reference = "cabunets-private:" + path;
  const fake = express();
  fake.use(express.json());
  fake.get("/storage/v1/bucket/private-test", (_req, res) => res.json({ id: "private-test", public: false }));
  fake.get("/storage/v1/object/info/private-test/*", (_req, res) => res.json({ size: 12 }));
  fake.post("/storage/v1/object/list-v2/private-test", (_req, res) => res.json({
    objects: [{ name: path, key: path, id: "fixture", metadata: { size: 12 } }], folders: [], hasNext: false,
  }));
  const { server, url } = await listen(fake);
  try {
    await mongoose.connect(uri);
    const db = mongoose.connection.db!;
    await db.collection("upload_records").insertOne({ _id: "fixture-record" as never, ownerId: owner, bytes: 12,
      state: "uploaded", reference, target: { bucket: "private-test", path } });
    await db.collection("upload_budgets").insertOne({ _id: owner as never, bytes: 12 });
    await db.collection("reclamations").insertOne({ attachements: [reference, url + "/storage/v1/object/public/uploads/old.png"] });
    const env = { ...process.env, NODE_ENV: "test", MONGO_URI: uri, SUPABASE_URL: url,
      SUPABASE_SERVICE_ROLE_KEY: "fixture-only", SUPABASE_PRIVATE_BUCKET: "private-test",
      UPLOAD_DIAGNOSTIC_KEY: "fixture-only-key-0123456789abcdef0123456789" };
    let cursor: string | null = null, pages = 0;
    const rows: Record<string, unknown>[] = [];
    do {
      const args = ["-r", "ts-node/register/transpile-only", "scripts/diagnosePrivateUploads.ts", "--dry-run", "--page-size", "1"];
      if (cursor) args.push("--cursor", cursor);
      const result = await execFileAsync(process.execPath, args, { cwd: process.cwd(), env, timeout: 30000 });
      const page = JSON.parse(result.stdout);
      assert.equal(page.incomplete, false);
      assert.ok(!result.stdout.includes(owner) && !result.stdout.includes(reference));
      rows.push(...page.rows); cursor = page.nextCursor; pages++;
      assert.ok(pages < 12);
    } while (cursor);
    assert.ok(pages >= 5);
    assert.ok(rows.some(r => r.classification === "linked"));
    assert.ok(rows.some(r => r.classification === "supabase-public"));
    assert.equal(await db.collection("upload_records").countDocuments(), 1);
    assert.equal(await db.collection("reclamations").countDocuments(), 1);
  } finally { await mongoose.disconnect(); await mongo.stop(); await close(server); }
});
