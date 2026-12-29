import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "module";
import { createHash, randomUUID } from "crypto";
import path from "path";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { captureCabupayBody } from "./helpers/cabupayCallback";
import { cabupayCallbackAuth } from "../src/middlewares/cabupayCallbackAuth";
import { CabupayFeeEvent, processNextFeeEvent, feeEvidenceStatus } from "../src/services/metier/cabupayFeeEvidence";
import { Order } from "../src/models/Order";
import Retrait from "../src/models/Retrait";

test("CP04 isolated financial evidence and delivery", { timeout: 180000 }, async t => {
  const gateway = createRequire(path.resolve(__dirname, "../../../cabupay/package.json"));
  const gm = gateway("mongoose"), axios = gateway("axios").default;
  const ops = gateway("./src/reliability/operations"), fees = gateway("./src/fees/service");
  const secure = gateway("./src/security/secureCallback");
  const { Transaction } = gateway("./src/models/Transaction");
  const { Payout } = gateway("./src/models/Payout");
  const { FeeEvidence, FeeAnomaly } = gateway("./src/fees/models");
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 120000 }],
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("cp04_isolated");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  process.env.NODE_ENV = "test";
  process.env.PAWAPAY_API_URL = "https://api.sandbox.pawapay.io/v2";
  process.env.PAWAPAY_API_TOKEN = "isolated-cp04";
  process.env.CABUPAY_APP_ID = "CABUNETS";
  const secret = process.env.CABUPAY_WEBHOOK_SECRET = "s".repeat(32);
  const key = "k".repeat(32), other = "b".repeat(32);
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const client = { id: "CABUNETS", keyHashes: [digest(key)], permissions: ["payment:read", "payout:read", "notification:manage"],
    callbacks: ["https://client.example/api/payments/cabupay-callback"], webhookSecret: secret };
  const reviewer = { ...client, id: "REVIEWER", keyHashes: [digest("r".repeat(32))], permissions: ["fees:review", "fees:global"], webhookSecret: "r".repeat(32) };
  process.env.CABUPAY_CLIENTS_JSON = JSON.stringify([client, reviewer, { ...client, id: "OTHER", keyHashes: [digest(other)], webhookSecret: "b".repeat(32) }]);
  const app = express();
  app.use(express.json({ verify: captureCabupayBody }));
  const route = "/api/payments/cabupay-callback", payoutRoute = "/api/retraits/cabupay-callback";
  app.post([route, payoutRoute], cabupayCallbackAuth, (_req, res) => res.sendStatus(500));
  app.use("/fees", gateway("./src/fees/routes").default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.on("listening", resolve));
  const base = "http://127.0.0.1:" + (server.address() as any).port;
  const post = async (url: string, body: any, token?: string) => fetch(base + url, { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
  const get = async (url: string, token?: string) => fetch(base + url, { headers: token ? { authorization: "Bearer " + token } : {} });
  const send = async (payload: any, invalid = false) => {
    const target = payload.operation === "deposit" ? route : payoutRoute;
    const body = Buffer.from(JSON.stringify(payload)), timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
    return fetch(base + target, { method: "POST", headers: { "content-type": "application/json",
      "x-cabupay-timestamp": timestamp, "x-cabupay-nonce": nonce,
      "x-cabupay-signature": secure.signCallback(target, timestamp, nonce, body, invalid ? "bad" : secret) }, body });
  };
  let loseAck = false, delivered: any[] = [];
  t.mock.method(secure, "sendSecureCallback", async (_client: any, _url: string, payload: any) => {
    delivered.push(payload);
    assert.equal((await send(payload)).status, 200);
    if (loseAck) { loseAck = false; throw Error("lost ack"); }
  });
  let offline = false, calls = 0;
  t.mock.method(axios, "get", async () => {
    calls++;
    if (offline) throw Error("offline");
    return { data: { startDate: "2026-01-01", endDate: "2026-01-02", wallets: [
      { country: "COD", currency: "CDF", provider: "AIRTEL_COD", breakdown: { openingBalance: "100", deposits: "50", fees: "-2", closingBalance: "148" } }
    ] } };
  });
  const depositId = randomUUID(), payoutId = randomUUID(), orderId = new mongoose.Types.ObjectId(), withdrawalId = new mongoose.Types.ObjectId();
  const day = "2026-01-01", observedAt = new Date().toISOString();
  const common = { appId: "CABUNETS", authenticatedOwner: true, reliabilityVersion: 2, providerAccountBinding: ops.accountBinding(),
    amount: "100", currency: "CDF", phone: "243812345678", correspondent: "AIRTEL_COD",
    callbackUrl: client.callbacks[0], status: "COMPLETED" };
  const evidence = { attested: true, kind: "deposit", transactionId: depositId, appId: "CABUNETS", principal: "100",
    principalCurrency: "CDF", wallet: { country: "COD", currency: "CDF", provider: "AIRTEL_COD" },
    level: "estimated", sourceRef: "tariff-1", lineRef: "line-1", documentHash: "a".repeat(64),
    periodStart: day, periodEnd: day, observedAt, conditions: "Synthetic reviewed test",
    totals: [{ currency: "CDF", amount: "2" }], components: [{ category: "operator", currency: "CDF", amount: "2" }], componentsComplete: true };
  try {
    await mongoose.connect(uri); await gm.connect(uri);
    await Transaction.create({ ...common, depositId, clientReference: String(orderId), country: "COD" });
    await Payout.create({ ...common, payoutId, clientReference: String(withdrawalId) });
    await Order.create({ _id: orderId, phoneNumber: "+243812345678", paymentPhone: "+243812345678", units: 100,
      price: 100, currency: "CDF", network: "Airtel", offerId: "offer", vendeurId: String(new mongoose.Types.ObjectId()),
      vendeurName: "Test", vendeurPhone: "+243812345678", depositId, status: "COMPLETED" });
    const withdrawal = await Retrait.create({ _id: withdrawalId, amount: 100, currency: "CDF", payoutId,
      status: "COMPLETED", methodPayment: { type: "Momo", intitule: "Test", number: "243812345678" }, type: "cabunet" });
    const beforeOrder = await Order.findById(orderId).lean(), beforeWithdrawal = await Retrait.findById(withdrawal._id).lean();
    await t.test("access isolation and unknown costs", async () => {
      assert.equal((await get("/fees/deposit/" + depositId)).status, 401);
      assert.equal((await get("/fees/deposit/" + depositId, other)).status, 404);
      assert.equal((await get("/fees/wallet-breakdowns/" + "a".repeat(64), key)).status, 403);
      assert.equal((await (await get("/fees/deposit/" + depositId, key)).json() as any).data.level, "unknown");
      assert.equal((await post("/fees/evidence", evidence, key)).status, 403);
      assert.equal((await post("/fees/evidence", { ...evidence, attested: false }, "r".repeat(32))).status, 400);
    });
    await t.test("estimate, confirmation, duplicates, signed retry and no financial mutation", async () => {
      const estimate = await fees.recordEvidence(evidence, reviewer);
      assert.equal((await fees.readFees("deposit", depositId, "CABUNETS")).level, "estimated");
      const confirmed = { ...evidence, level: "confirmed", sourceRef: "statement-1", documentHash: "b".repeat(64),
        totals: [{ currency: "CDF", amount: "0" }], components: [], componentsComplete: true };
      const result = await fees.recordEvidence(confirmed, reviewer);
      assert.equal((await fees.recordEvidence(confirmed, reviewer)).duplicate, true);
      assert.equal((await fees.readFees("deposit", depositId, "CABUNETS")).current.totals[0].amount, "0");
      loseAck = true;
      await fees.deliverFeeEvent();
      await FeeEvidence.updateMany({ pending: true }, { $set: { nextAt: new Date(0) } });
      while (await fees.deliverFeeEvent()) {}
      assert.ok(delivered.filter(x => x.eventId === estimate.id).length >= 1);
      assert.ok(delivered.filter(x => x.eventId === result.id).length >= 1);
      while (await processNextFeeEvent()) {}
      assert.equal((await CabupayFeeEvent.findById(result.id))?.state, "completed");
      const local = await CabupayFeeEvent.find({ transactionId: depositId }).lean();
      assert.equal(feeEvidenceStatus(local).level, "confirmed");
      assert.equal(feeEvidenceStatus(local).current.totals[0].amount, "0");
      assert.equal((await send(delivered[0], true)).status, 401);
      assert.deepEqual(await Order.findById(orderId).lean(), beforeOrder);
      assert.deepEqual(await Retrait.findById(withdrawalId).lean(), beforeWithdrawal);
    });
    await t.test("multi-currency corrections and contradictory sources", async () => {
      const p = { ...evidence, kind: "payout", transactionId: payoutId, level: "confirmed", documentHash: "c".repeat(64),
        totals: [{ currency: "CDF", amount: "2.0001" }, { currency: "USD", amount: "0.25" }],
        components: [{ category: "pawapay", currency: "CDF", amount: "2.0001" }, { category: "tax", currency: "USD", amount: "0.25" }] };
      const first = await fees.recordEvidence(p, reviewer);
      const corrected = await fees.recordEvidence({ ...p, documentHash: "d".repeat(64), supersedes: first.id }, reviewer);
      assert.equal((await fees.readFees("payout", payoutId, "CABUNETS")).current._id, corrected.id);
      await assert.rejects(fees.recordEvidence({ ...p, principal: "101" }, reviewer), /PRINCIPAL/);
      await assert.rejects(fees.recordEvidence({ ...p, principalCurrency: "USD" }, reviewer), /PRINCIPAL/);
      await assert.rejects(fees.recordEvidence({ ...p, transactionId: randomUUID() }, reviewer), /NOT_FOUND/);
      await assert.rejects(fees.recordEvidence({ ...p, totals: [{ currency: "CDF", amount: "1" }] }, reviewer), /TOTAL/);
      await assert.rejects(fees.recordEvidence({ ...p, sourceRef: "changed" }, reviewer), /SOURCE_CONFLICT/);
      assert.equal((await fees.readFees("payout", payoutId, "CABUNETS")).level, "conflict");
      assert.ok(await FeeAnomaly.countDocuments());
      await FeeEvidence.updateMany({ pending: true }, { $set: { nextAt: new Date(0) } });
      while (await fees.deliverFeeEvent()) {}
      while (await processNextFeeEvent()) {}
      assert.equal((await CabupayFeeEvent.findOne({ transactionId: payoutId }))?.state, "completed");
      assert.deepEqual(await Retrait.findById(withdrawalId).lean(), beforeWithdrawal);
    });
    await t.test("global breakdown, duplicate retrieval, outage and scoped summaries", async () => {
      const r = await fees.refreshBreakdown("2026-01-01", "2026-01-02");
      assert.equal(r.scope, "account");
      assert.equal(r.wallets[0].breakdown.fees, "-2");
      await assert.rejects(fees.refreshBreakdown("2026-01-01", "2026-01-02"), /RATE_LIMITED/);
      const gates = Transaction.db.collection("provider_check_gates");
      await gates.deleteMany({ _id: "fees:" + ops.accountBinding() } as any);
      assert.equal((await fees.refreshBreakdown("2026-01-01", "2026-01-02")).id, r.id);
      await gates.deleteMany({ _id: "fees:" + ops.accountBinding() } as any);
      offline = true;
      await assert.rejects(fees.refreshBreakdown("2026-01-01", "2026-01-02"));
      assert.equal(calls, 3);
      const summary = await fees.feeSummary("CABUNETS", new Date().toISOString().slice(0,10), new Date().toISOString().slice(0,10));
      assert.equal(summary.counts.confirmed, 1); assert.equal(summary.counts.conflict, 1);
      assert.equal(summary.complete, false);
      await assert.rejects(fees.refreshBreakdown("2026-02-30", "2026-03-01"), /INVALID_PERIOD/);
    });
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await mongoose.disconnect(); await gm.disconnect(); await repl.stop();
  }
});

