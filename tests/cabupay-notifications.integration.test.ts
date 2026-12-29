import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "module";
import { createHash, randomUUID } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { captureCabupayBody } from "./helpers/cabupayCallback";
import { cabupayCallbackAuth } from "../src/middlewares/cabupayCallbackAuth";
import { CabupayInbox, processNextCabupayEvent, storeEvent } from "../src/services/metier/cabupayInbox";

test("CP03 durable delivery, verification and recovery", { timeout: 180000 }, async t => {
  const gateway = createRequire(path.resolve(__dirname, "../../../cabupay/package.json"));
  const gm = gateway("mongoose"), axios = gateway("axios").default;
  const ops = gateway("./src/reliability/operations");
  const secure = gateway("./src/security/secureCallback");
  const { Transaction } = gateway("./src/models/Transaction");
  const { PawaInbox } = gateway("./src/security/pawapayWebhook");
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 120000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("cp03_isolated");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  process.env.NODE_ENV = "test";
  process.env.PAWAPAY_API_URL = "https://api.sandbox.pawapay.io/v2";
  process.env.PAWAPAY_API_TOKEN = "cp03-test-token";
  process.env.CABUPAY_WEBHOOK_SECRET = "s".repeat(32);
  process.env.CABUPAY_APP_ID = "CABUNETS";
  const secret = process.env.CABUPAY_WEBHOOK_SECRET;
  const { Order } = await import("../src/models/Order");
  const { handleCabupayWebhook } = await import("../src/controllers/utilitaires/cabupayPaymentController");
  const { OrderNotificationService } = await import("../src/services/metier/orderNotificationService");
  t.mock.method(OrderNotificationService, "sendWhatsAppNotification", async () => true as any);
  let posts = 0, gets = 0, received = 0, loseAck = true, remote: any;
  const sent: any[] = [];
  t.mock.method(axios, "post", async (_url: string, data: any) => {
    posts++; remote = data;
    return { data: { depositId: data.depositId, status: "ACCEPTED" } };
  });
  t.mock.method(axios, "get", async () => {
    gets++;
    if (remote.offline) throw Error("offline");
    return { data: { status: "FOUND", data: { ...remote, status: "COMPLETED", ...remote.override } } };
  });
  const app = express();
  app.use(express.json({ verify: captureCabupayBody }));
  app.post("/api/payments/cabupay-callback", cabupayCallbackAuth, async (req, res) => {
    received++; await handleCabupayWebhook(req, res);
  });
  app.use("/operations", gateway("./src/reliability/operationsAdmin").default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.on("listening", resolve));
  const route = "/api/payments/cabupay-callback";
  const url = "http://127.0.0.1:" + (server.address() as any).port + route;
  process.env.CABUPAY_CLIENTS_JSON = JSON.stringify([{ id: "CABUNETS",
    keyHashes: [createHash("sha256").update("k".repeat(32)).digest("hex")],
    permissions: ["notification:manage"], callbacks: ["https://client.example/callback"], webhookSecret: secret },
    { id: "OTHER", keyHashes: [createHash("sha256").update("b".repeat(32)).digest("hex")],
      permissions: ["notification:manage"], callbacks: [], webhookSecret: "t".repeat(32) }]);
  async function send(payload: any, invalid = false) {
    const body = Buffer.from(JSON.stringify(payload)), timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
    const signature = secure.signCallback(route, timestamp, nonce, body, invalid ? "bad" : secret);
    sent.push({ nonce, signature, eventId: payload.eventId });
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json",
      "x-cabupay-timestamp": timestamp, "x-cabupay-nonce": nonce, "x-cabupay-signature": signature }, body });
    return response.status;
  }
  t.mock.method(secure, "sendSecureCallback", async (_client: any, _url: string, payload: any) => {
    const status = await send(payload);
    assert.equal(status, 200);
    if (loseAck) { loseAck = false; throw Error("ack lost"); }
  });
  const dto = (ref: string) => ({ appId: "CABUNETS", clientReference: ref, amount: "100", currency: "CDF",
    phone: "243812345678", correspondent: "AIRTEL_COD", callbackUrl: "https://client.example/callback" });
  const clearGate = () => Transaction.db.collection("provider_check_gates").deleteMany({});
  try {
    await mongoose.connect(uri); await gm.connect(uri); await ops.ensureReliabilityIndexes();
    await t.test("lost acknowledgement retries the same event with a new nonce and one business transition", async () => {
      const order = await Order.create({ phoneNumber: "+243812345678", paymentPhone: "+243812345678", units: 100,
        price: 100, currency: "CDF", network: "Airtel", offerId: "offer", vendeurId: String(new mongoose.Types.ObjectId()),
        vendeurName: "Test", vendeurPhone: "+243812345678", status: "PENDING", paymentInitiationState: "starting" });
      const { record } = await ops.initiateOperation("deposit", dto(String(order._id)));
      await Order.updateOne({ _id: order._id }, { $set: { depositId: record.depositId } });
      await clearGate();
      const refreshed = await ops.readOperation("deposit", record.depositId);
      assert.equal(refreshed.verification.refreshResult, "VERIFIED");
      assert.ok(refreshed.verification.lastVerifiedAt);
      assert.equal(await ops.deliverNextNotification(), true);
      const after = await Order.findById(order._id).lean();
      assert.equal(after?.status, "COMPLETED");
      await Transaction.updateOne({ depositId: record.depositId }, { $set: { notificationNextAt: new Date(0) } });
      assert.equal(await ops.deliverNextNotification(), true);
      assert.equal((await Order.findById(order._id).lean())?.__v, after?.__v);
      assert.equal(sent[0].eventId, sent[1].eventId);
      assert.notEqual(sent[0].nonce, sent[1].nonce);
      assert.notEqual(sent[0].signature, sent[1].signature);
      assert.equal(posts, 1); assert.equal(received, 1);
      const payload = (await Transaction.findOne({ depositId: record.depositId }).lean()).notificationPayload;
      assert.equal(await send(payload, true), 401);
      const saved = await Transaction.findOne({ depositId: record.depositId }).lean();
      assert.equal(saved.notificationHistory.at(-1).result, "acknowledged");
      const adminUrl = url.replace(route, "/operations/deposit/" + record.depositId + "/resend");
      const resend = (key?: string) => fetch(adminUrl, { method: "POST", headers: key ? { authorization: "Bearer " + key } : {} });
      assert.equal((await resend()).status, 401);
      assert.equal((await resend("b".repeat(32))).status, 409);
      assert.equal((await resend("k".repeat(32))).status, 202);
      assert.equal(await ops.deliverNextNotification(), true);
      assert.equal(posts, 1); assert.equal(received, 1);
      const inboxId = "deposit:" + record.depositId + ":COMPLETED:" + "a".repeat(64);
      await PawaInbox.create({ _id: inboxId, kind: "deposit", transactionId: record.depositId,
        status: "COMPLETED", state: "review", reason: "VERIFICATION_RETRY_EXHAUSTED", receivedAt: new Date() });
      const operations = url.replace(route, "/operations");
      const other = await fetch(operations + "/incoming/" + encodeURIComponent(inboxId) + "/retry",
        { method: "POST", headers: { authorization: "Bearer " + "b".repeat(32) } });
      assert.equal(other.status, 409);
      const retry = await fetch(operations + "/incoming/" + encodeURIComponent(inboxId) + "/retry",
        { method: "POST", headers: { authorization: "Bearer " + "k".repeat(32) } });
      assert.equal(retry.status, 202); assert.equal(posts, 1);
    });
    await t.test("financial mismatches suspend confirmation and failed refresh preserves final status", async () => {
      for (const change of [{ amount: "101" }, { currency: "USD" }, { depositId: randomUUID() },
        { payer: undefined }, { payer: { type: "MMO", accountDetails: { phoneNumber: "999999999", provider: "AIRTEL_COD" } } }]) {
        const { record } = await ops.initiateOperation("deposit", dto(randomUUID()));
        remote.override = change; await clearGate();
        assert.equal((await ops.readOperation("deposit", record.depositId)).verification.reviewRequired, true);
        assert.equal((await Transaction.findOne({ depositId: record.depositId })).status, "ACCEPTED");
      }
      const { record } = await ops.initiateOperation("deposit", dto(randomUUID()));
      await clearGate(); await ops.readOperation("deposit", record.depositId);
      remote.offline = true; await clearGate();
      const failed = await ops.readOperation("deposit", record.depositId);
      assert.equal(failed.verification.financialStatus, "COMPLETED");
      assert.notEqual(failed.verification.refreshResult, "VERIFIED");
      assert.ok(failed.verification.lastVerifiedAt);
      const before = gets;
      const results = await Promise.all(Array.from({ length: 8 }, () => ops.readOperation("deposit", record.depositId)));
      assert.ok(gets - before <= 1);
      assert.ok(results.every((r: any) => r.verification.refreshResult !== "VERIFIED"));
    });
    await t.test("a persisted event survives a separate process and waits for its local order", async () => {
      const reference = String(new mongoose.Types.ObjectId()), id = randomUUID();
      const eventId = createHash("sha256").update(`cabupay:deposit:${id}:final`).digest("hex");
      const payload = { eventId, applicationId: "CABUNETS", operation: "deposit", clientReference: reference,
        depositId: id, status: "COMPLETED", providerStatus: "COMPLETED", resolution: "provider_final", amount: "100", currency: "CDF",
        amountSource: "pawapay_status_matched", providerAmount: "100", providerCurrency: "CDF" };
      await assert.rejects(storeEvent("deposit", { ...payload, applicationId: "OTHER" }), /INVALID_EVENT/);
      await assert.rejects(storeEvent("deposit", { ...payload, providerAmount: undefined }), /INVALID_EVENT/);
      assert.equal(await send(payload), 503);
      await CabupayInbox.updateOne({ _id: eventId }, { $set: { nextAttemptAt: new Date(0) } });
      const script = "require('mongoose').connect(process.env.CP03_TEST_URI).then(async()=>{await require('./src/services/metier/cabupayInbox').processNextCabupayEvent(); await require('mongoose').disconnect()}).catch(()=>process.exit(1))";
      await promisify(execFile)(process.execPath, ["-r", "ts-node/register/transpile-only", "-e", script],
        { cwd: path.resolve(__dirname, ".."), env: { ...process.env, CP03_TEST_URI: uri } });
      const pending: any = await CabupayInbox.findById(eventId).lean();
      assert.equal(pending.state, "pending"); assert.ok(pending.attempts >= 2);
      await Order.create({ _id: reference, phoneNumber: "+243812345678", paymentPhone: "+243812345678", units: 100,
        price: 100, currency: "CDF", network: "Airtel", offerId: "offer", vendeurId: String(new mongoose.Types.ObjectId()),
        vendeurName: "Test", vendeurPhone: "+243812345678", status: "PENDING", paymentInitiationState: "unknown" });
      await CabupayInbox.updateOne({ _id: eventId }, { $set: { nextAttemptAt: new Date(0) } });
      assert.equal(await processNextCabupayEvent(), true);
      assert.equal((await Order.findById(reference))?.status, "COMPLETED");
      await assert.rejects(storeEvent("deposit", { ...payload, amount: "101", providerAmount: "101" }), /CONFLICT/);
      assert.equal((await CabupayInbox.findById(eventId))?.state, "review");
    });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await mongoose.disconnect(); await gm.disconnect(); await repl.stop();
  }
});
