import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "module";
import path from "path";
import { randomUUID, createHash } from "crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";

// Uses Cabupay's own MongoDB driver and models against an isolated local replica set.
test("Cabupay CP02 atomic initiation, reconciliation and durable delivery", { timeout: 180000 }, async t => {
  const gateway = createRequire(path.resolve(__dirname, "../../../cabupay/package.json"));
  const mongo = gateway("mongoose");
  const axios = gateway("axios").default;
  const ops = gateway("./src/reliability/operations");
  const { Transaction } = gateway("./src/models/Transaction");
  const { Payout } = gateway("./src/models/Payout");
  const callbacks = gateway("./src/security/secureCallback");
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 120000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("cp02_isolated");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  process.env.NODE_ENV = "test";
  process.env.PAWAPAY_API_URL = "https://api.sandbox.pawapay.io/v2";
  process.env.PAWAPAY_API_TOKEN = "test-only";
  const key = "k".repeat(32);
  process.env.CABUPAY_CLIENTS_JSON = JSON.stringify(["A", "B"].map(id => ({
    id, keyHashes: [createHash("sha256").update(key + id).digest("hex")],
    permissions: [], callbacks: ["https://client.example/callback"], webhookSecret: id.repeat(32),
  })));
  let posts = 0, gets = 0, deliveries = 0, failDelivery = false, mode = "timeout", remoteStatus = "COMPLETED";
  let lastPayload: any;
  t.mock.method(axios, "post", async (_url: string, payload: any) => {
    posts++; lastPayload = payload;
    await new Promise(resolve => setTimeout(resolve, 15));
    if (mode === "timeout") throw new Error("simulated lost response");
    if (mode === "invalid") return { data: {} };
    return { data: { [payload.depositId ? "depositId" : "payoutId"]: payload.depositId || payload.payoutId,
      status: mode === "duplicate" ? "DUPLICATE_IGNORED" : mode === "rejected" ? "REJECTED" : "ACCEPTED" } };
  });
  t.mock.method(axios, "get", async (_url: string) => {
    gets++;
    if (remoteStatus === "offline") throw new Error("simulated outage");
    if (remoteStatus === "missing") return { data: { status: "NOT_FOUND" } };
    const field = lastPayload.depositId ? "depositId" : "payoutId";
    return { data: { status: "FOUND", data: { [field]: lastPayload[field], status: remoteStatus,
      amount: lastPayload.amount, currency: lastPayload.currency, payer: lastPayload.payer, recipient: lastPayload.recipient } } };
  });
  t.mock.method(callbacks, "sendSecureCallback", async () => { deliveries++; if (failDelivery) throw new Error("offline"); });
  const dto = { appId: "A", clientReference: "CMD-1", amount: "10", currency: "USD", phone: "243812345678",
    correspondent: "AIRTEL_COD", country: "COD", callbackUrl: "https://client.example/callback", description: "Payment" };
  const clearGate = () => Transaction.db.collection("provider_check_gates").deleteMany({});
  try {
    await mongo.connect(uri);
    await ops.ensureReliabilityIndexes();
    await t.test("concurrent identical requests send once, conflicts never send", async () => {
      const results = await Promise.all(Array.from({ length: 12 }, () => ops.initiateOperation("deposit", dto)));
      assert.equal(posts, 1);
      assert.equal(new Set(results.map((r: any) => r.record.depositId)).size, 1);
      assert.equal(results[0].record.status, "PENDING");
      await assert.rejects(ops.initiateOperation("deposit", { ...dto, amount: "11" }), /différentes/);
      await assert.rejects(ops.initiateOperation("deposit", { ...dto, phone: "243812345679" }), /différentes/);
      assert.equal(posts, 1);
    });
    const first = await Transaction.findOne({ appId: "A", clientReference: "CMD-1" }).lean();
    await t.test("outage and not found never establish failure, then verified success", async () => {
      remoteStatus = "offline"; await clearGate(); assert.equal(await ops.checkOperation("deposit", first.depositId), null);
      remoteStatus = "missing"; await clearGate(); assert.equal((await ops.checkOperation("deposit", first.depositId)).status, "NOT_FOUND");
      assert.equal((await Transaction.findOne({ depositId: first.depositId })).status, "PENDING");
      remoteStatus = "COMPLETED"; await clearGate();
      assert.equal((await ops.checkOperation("deposit", first.depositId)).status, "FOUND");
      assert.equal((await Transaction.findOne({ depositId: first.depositId })).status, "COMPLETED");
      assert.equal(await ops.deliverNextNotification(), true); assert.equal(deliveries, 1);
      assert.equal(await ops.deliverNextNotification(), false);
      assert.equal(gets, 3);
    });
    await t.test("late and contradictory results cannot overwrite a final result", async () => {
      await ops.applyObservation("deposit", first.depositId, "initiation", "ACCEPTED");
      await ops.applyObservation("deposit", first.depositId, "query", "FAILED");
      const saved = await Transaction.findOne({ depositId: first.depositId });
      assert.equal(saved.status, "COMPLETED"); assert.equal(saved.reviewRequired, true);
      assert.ok(saved.observations.some((o: any) => o.conflict));
    });
    await t.test("reference namespaces, duplicate responses and definitive failure", async () => {
      mode = "duplicate";
      const other = await ops.initiateOperation("deposit", { ...dto, appId: "B" });
      assert.equal(other.record.status, "PENDING"); assert.equal(other.record.initiationStatus, "DUPLICATE_IGNORED");
      mode = "accepted";
      const payout = await ops.initiateOperation("payout", dto);
      assert.equal(payout.record.status, "ACCEPTED"); assert.equal(posts, 3);
      remoteStatus = "FAILED"; await clearGate();
      assert.equal((await ops.checkOperation("payout", payout.record.payoutId)).status, "FOUND");
      assert.equal((await Payout.findOne({ payoutId: payout.record.payoutId })).status, "FAILED");
    });
    await t.test("invalid responses and rejected initiations remain distinct", async () => {
      mode = "invalid"; const invalid = await ops.initiateOperation("deposit", { ...dto, clientReference: "INVALID" });
      assert.equal(invalid.record.status, "PENDING"); assert.equal(invalid.record.verificationState, "uncertain");
      mode = "rejected"; const rejected = await ops.initiateOperation("deposit", { ...dto, clientReference: "REJECT" });
      assert.equal(rejected.record.status, "REJECTED"); assert.equal(rejected.record.resolution, "initiation_rejected");
      await ops.initiateOperation("deposit", { ...dto, clientReference: "INVALID" });
      assert.equal(posts, 5);
    });
    await t.test("a persisted operation survives interruption and failed delivery is retried", async () => {
      await Transaction.updateMany({}, { $set: { notificationPending: false } });
      await Payout.updateMany({}, { $set: { notificationPending: false } });
      const original = await Transaction.findOne({ appId: "A", clientReference: "INVALID" });
      const interruptedId = randomUUID();
      const copy = original.toObject();
      delete copy._id;
      await Transaction.create({ ...copy, depositId: interruptedId, clientReference: "CRASH-BEFORE-SEND" });
      const resumed = await ops.initiateOperation("deposit", { ...dto, clientReference: "CRASH-BEFORE-SEND" });
      assert.equal(resumed.record.depositId, interruptedId); assert.equal(posts, 5);
      await ops.applyObservation("deposit", interruptedId, "query", "COMPLETED", { amount: "10", currency: "USD" });
      failDelivery = true;
      assert.equal(await ops.deliverNextNotification(), true);
      const pending = await Transaction.findOne({ depositId: interruptedId });
      assert.equal(pending.notificationPending, true);
      await Transaction.updateOne({ depositId: interruptedId }, { $set: { notificationNextAt: new Date(0) } });
      failDelivery = false;
      // Another previously resolved operation may also have a pending notification.
      for (let i = 0; i < 5 && await ops.deliverNextNotification(); i++) { /* drain */ }
      assert.equal((await Transaction.findOne({ depositId: interruptedId })).notificationPending, false);
      assert.equal(posts, 5);
    });
  } finally { await mongo.disconnect(); await repl.stop(); }
});
