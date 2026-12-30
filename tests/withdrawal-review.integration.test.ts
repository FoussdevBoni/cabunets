import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import express from "express";
import jwt from "jsonwebtoken";
import { createRequire } from "module";
import { createHash } from "crypto";
import path from "path";

test("B3-F withdrawal recovery on isolated MongoDB", { timeout: 180000 }, async t => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "b3f-isolated-test-only";
  process.env.CABUPAY_APP_ID = "CABUNETS";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 120000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("withdrawal_b3f");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  let server: any;
  try {
    await mongoose.connect(uri);
    const { default: Retrait } = await import("../src/models/Retrait");
    const { Setting } = await import("../src/models/Setting");
    const { checkWithdrawal, syncNextWithdrawal } = await import("../src/services/metier/withdrawalReview");
    const { isReserved } = await import("../src/services/metier/withdrawalAccounting");
    const { handlePayoutWebhook } = await import("../src/controllers/metier/retraitController");
    const { cabupayPayoutService: gateway } = await import("../src/services/providers/cabupayPayoutService");
    const { deliverNextWithdrawalNotice } = await import("../src/services/metier/withdrawalNotification");
    const { vendeurService } = await import("../src/services/metier/vendeurService");
    const { cabupayWhatsappService } = await import("../src/services/providers/cabupayWhatsappService");
    const setting = await Setting.getDefault();
    const snapshot = { amount: 28500, currency: "CDF", baseCurrency: setting.baseCurrency,
      rate: 2850, baseAmount: 10, recordedAt: new Date() };
    const sellerId = new mongoose.Types.ObjectId();
    const create = (extra: any = {}) => Retrait.create({ type: "vendeur", vendeurId: sellerId,
      amount: 28500, currency: "CDF", status: "ACCEPTED", payoutInitiationState: "accepted", payoutId: randomUUID(),
      financialSnapshot: snapshot, methodPayment: { type: "Momo", number: "test", intitule: "Test" }, ...extra });
    let answer: any, calls: string[] = [], offline = false;
    t.mock.method(gateway, "initiatePayout", async () => { throw Error("Forbidden initiation"); });
    t.mock.method(gateway, "getPayout", async (ref: string, refresh?: boolean) => {
      calls.push(ref); assert.equal(refresh, true);
      if (offline) throw Error("offline");
      return answer;
    });
    const response = (w: any, status: string, id = w.payoutId) => ({ success: true, data: {
      clientReference: String(w._id), payoutId: id, amount: "28500", currency: "CDF", status,
      resolution: ["COMPLETED", "FAILED"].includes(status) ? "provider_final" : undefined,
      verification: { refreshResult: "VERIFIED", verificationSource: "pawapay_query",
        lastVerifiedAt: new Date().toISOString(), financialStatus: status, reviewRequired: false } } });
    const callback = async (w: any, status: "COMPLETED" | "FAILED") => {
      let code = 200;
      const res: any = { status(n: number) { code = n; return this; }, json() { return this; } };
      await handlePayoutWebhook({ body: { clientReference: String(w._id), payoutId: w.payoutId,
        amount: "28500", currency: "CDF", status, providerStatus: status, operation: "payout",
        applicationId: "CABUNETS", resolution: "provider_final", amountSource: "pawapay_status_matched",
        providerAmount: "28500", providerCurrency: "CDF" } } as any, res);
      return code;
    };
    await t.test("approval is unreserved; timeout and unverified statuses retain funds", async () => {
      const approval = await create({ status: "PENDING", payoutId: undefined, payoutInitiationState: undefined });
      assert.equal(isReserved(approval), false);
      assert.equal(await checkWithdrawal(String(approval._id)), null);
      const w = await create();
      for (const status of ["PROCESSING", "IN_RECONCILIATION", "NOT_FOUND", "DUPLICATE_IGNORED", "REJECTED"]) {
        answer = response(w, status);
        const checked = await checkWithdrawal(String(w._id));
        assert.equal(checked?.status, "ACCEPTED"); assert.equal(isReserved(checked!), true);
        await Retrait.updateOne({ _id: w._id }, { $unset: { "reconciliation.lastCheckedAt": "" } });
      }
      offline = true;
      const checked = await checkWithdrawal(String(w._id));
      assert.equal(checked?.reconciliation?.lastCheckResult, "CONSULTATION_ERROR");
      assert.equal(isReserved(checked!), true); offline = false;
      await Retrait.updateOne({ _id: w._id }, { $set: { "reconciliation.reviewRequired": true } });
    });
    await t.test("recover missing reference and finalize only verified evidence", async () => {
      const id = randomUUID(), w = await create({ status: "PENDING", payoutId: undefined, payoutInitiationState: "unknown" });
      answer = response(w, "COMPLETED", id);
      const checked = await checkWithdrawal(String(w._id));
      assert.equal(calls.at(-1), String(w._id)); assert.equal(checked?.status, "COMPLETED");
      assert.equal(checked?.payoutId, id); assert.equal(checked?.financialSnapshot?.baseAmount, 10);
      assert.equal(checked?.financialSnapshot?.rate, 2850); assert.equal(checked?.businessNotification?.state, "pending");
      assert.equal(await checkWithdrawal(String(w._id)), null);
      const notice = t.mock.method(cabupayWhatsappService, "notifyAnnonce", async () => true);
      t.mock.method(vendeurService, "getVendeurById", async () => ({ whatsappNumber: "test" }) as any);
      assert.equal(await deliverNextWithdrawalNotice(), true);
      assert.equal(await deliverNextWithdrawalNotice(), false);
      assert.equal(notice.mock.callCount(), 1);
      const final = await Retrait.findById(w._id);
      assert.equal(final?.businessNotification?.state, "accepted");
    });
    await t.test("concurrent callback and refresh settle once; conflicts require review", async () => {
      const w = await create(); answer = response(w, "FAILED");
      await Promise.all([checkWithdrawal(String(w._id)), callback(w, "FAILED"), callback(w, "FAILED")]);
      const final = await Retrait.findById(w._id);
      assert.equal(final?.status, "REJECTED"); assert.equal(isReserved(final!), false);
      assert.deepEqual(final?.financialSnapshot?.toObject?.() || final?.financialSnapshot, (await Retrait.findById(w._id))?.financialSnapshot?.toObject?.() || final?.financialSnapshot);
      assert.equal(await callback(w, "COMPLETED"), 409);
      assert.equal((await Retrait.findById(w._id))?.reconciliation?.reviewReason, "CONFLICTING_RESULTS");
    });
    await t.test("mismatched evidence and missing initiation state retain funds", async () => {
      const w = await create(); answer = response(w, "FAILED"); answer.data.currency = "USD";
      const checked = await checkWithdrawal(String(w._id));
      assert.equal(checked?.status, "ACCEPTED"); assert.equal(checked?.reconciliation?.reviewRequired, true);
      const legacy = await create({ financialSnapshot: undefined });
      assert.equal(await callback(legacy, "FAILED"), 200);
      assert.equal((await Retrait.findById(legacy._id))?.status, "REJECTED");
      const historic = await create({ payoutInitiationState: undefined });
      assert.equal(await callback(historic, "FAILED"), 200);
      assert.equal((await Retrait.findById(historic._id))?.reconciliation?.reviewReason, "HISTORICAL_REVIEW_REQUIRED");
    });
    await t.test("only an explicit gateway initiation rejection can settle without a provider status", async () => {
      const w = await create({ status: "PENDING", payoutInitiationState: "unknown" });
      answer = response(w, "REJECTED");
      answer.data.resolution = "initiation_rejected";
      answer.data.verification = { financialStatus: "REJECTED", source: "initiation", refreshResult: "NOT_FOUND", reviewRequired: false };
      const checked = await checkWithdrawal(String(w._id));
      assert.equal(checked?.status, "REJECTED");
      assert.equal(isReserved(checked!), false);
      assert.ok(checked?.reconciliation?.history?.some(h => h.result === "FAILED"));
    });
    await t.test("an interrupted business notification requires review without automatic resend", async () => {
      const w = await create({ status: "COMPLETED", businessNotification: {
        state: "sending", leaseUntil: new Date(0), attempts: 1 } });
      await deliverNextWithdrawalNotice();
      assert.equal((await Retrait.findById(w._id))?.businessNotification?.state, "review");
    });
    await t.test("authenticated Cabupay refresh contract supports a client reference", async child => {
      const load = createRequire(path.resolve(__dirname, "../../../cabupay/package.json"));
      const gm = load("mongoose"), axios = load("axios").default;
      const { Payout } = load("./src/models/Payout");
      const { accountBinding } = load("./src/reliability/operations");
      const key = "k".repeat(32), id = randomUUID();
      process.env.PAWAPAY_API_URL = "https://api.sandbox.pawapay.io/v2";
      process.env.PAWAPAY_API_TOKEN = "b3f-isolated";
      process.env.CABUPAY_CLIENTS_JSON = JSON.stringify([{ id: "CABUNETS",
        keyHashes: [createHash("sha256").update(key).digest("hex")], permissions: ["payout:read"],
        callbacks: ["https://client.example/callback"], webhookSecret: "s".repeat(32) }]);
      const w = await create({ status: "PENDING", payoutId: undefined, payoutInitiationState: "unknown" });
      let reads = 0;
      child.mock.method(axios, "get", async () => {
        reads++;
        return { data: { status: "FOUND", data: { payoutId: id, status: "COMPLETED", amount: "28500",
          currency: "CDF", recipient: { type: "MMO", accountDetails: { phoneNumber: "243812345678", provider: "AIRTEL_COD" } } } } };
      });
      const api = express(); api.use("/v1/payouts", load("./src/routes/payoutRoutes").default);
      const listener = api.listen(0, "127.0.0.1");
      await new Promise<void>(resolve => listener.on("listening", resolve));
      try {
        await gm.connect(uri);
        await Payout.create({ payoutId: id, appId: "CABUNETS", authenticatedOwner: true, reliabilityVersion: 2,
          providerAccountBinding: accountBinding(), clientReference: String(w._id), amount: "28500", currency: "CDF",
          phone: "243812345678", correspondent: "AIRTEL_COD", status: "ACCEPTED", callbackUrl: "https://client.example/callback" });
        const url = "http://127.0.0.1:" + (listener.address() as any).port + "/v1/payouts/" + w._id + "?refresh=true";
        assert.equal((await fetch(url)).status, 401);
        answer = await (await fetch(url, { headers: { authorization: "Bearer " + key } })).json();
        assert.equal(answer.data.verification.refreshResult, "VERIFIED");
        assert.equal((await checkWithdrawal(String(w._id)))?.status, "COMPLETED");
        assert.equal(reads, 1);
      } finally {
        await new Promise<void>(resolve => listener.close(() => resolve()));
        await gm.disconnect();
      }
    });
    await t.test("periodic sync and administrative access", async () => {
      const w = await create(); answer = response(w, "COMPLETED");
      assert.equal(await syncNextWithdrawal(), true);
      assert.equal((await Retrait.findById(w._id))?.status, "COMPLETED");
      const { default: User } = await import("../src/models/User");
      const { Vendeur } = await import("../src/models/Vendeur");
      const { Admin } = await import("../src/models/Admin");
      const seller = await User.create({ email: "seller-b3f@test.invalid", password: "TestPassword123", role: "vendeur" });
      const admin = await User.create({ email: "admin-b3f@test.invalid", password: "TestPassword123", role: "admin" });
      await Vendeur.create({ _id: seller._id, whatsappNumber: "+243820000003", paymentAmount: 0 });
      await Admin.create({ _id: admin._id });
      const app = express(); app.use(express.json());
      app.use("/retraits", (await import("../src/routes/metier/retraitRoutes")).default);
      server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.on("listening", resolve));
      const request = (user?: any) => fetch(`http://127.0.0.1:${server.address().port}/retraits/diagnostics`, {
        headers: user ? { Authorization: "Bearer " + jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET!, { expiresIn: "1h" }) } : {} });
      assert.equal((await request()).status, 401); assert.equal((await request(seller)).status, 403);
      assert.equal((await request(admin)).status, 200);
    });
  } finally {
    if (server) await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await mongoose.disconnect(); await repl.stop();
  }
});

