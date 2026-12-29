import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import axios from "axios";
import { createHmac, randomUUID } from "crypto";
import express from "express";

test("B5 : remboursements financiers vérifiés et réservations", { timeout: 180000 }, async t => {
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 60000 }] });
  try {
    await mongoose.connect(repl.getUri("refund_b5_test"));
    process.env.CABUPAY_URL = "https://cabupay.invalid/v1";
    process.env.CABUPAY_API_KEY = "a".repeat(40);
    process.env.CABUPAY_REFUND_CALLBACK_URL = "https://cabunets.invalid/api/refunds/cabupay-callback";
    process.env.CABUPAY_APP_ID = "CABUNETS";
    t.mock.method(axios, "get", async () => ({ data: { enabled: true, mode: "full",
      feeMode: "verified_zero", reference: "TEST-CONTRACT" } }) as any);
    const { default: User } = await import("../src/models/User");
    const { default: Retrait } = await import("../src/models/Retrait");
    const { default: Notification } = await import("../src/models/Notification");
    const { reconcile } = await import("../src/services/metier/financialReconciliationEngine");
    const { Order } = await import("../src/models/Order");
    const { Setting } = await import("../src/models/Setting");
    const { FinancialRefund, RefundPolicy } = await import("../src/models/FinancialRefund");
    const { CabupayFeeEvent } = await import("../src/services/metier/cabupayFeeEvidence");
    const { availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    const { withWithdrawalReservation } = await import("../src/services/metier/withdrawalReservation");
    const { createRefundPolicy, activateRefundPolicy, requestRefund, decideRefund, executeRefund,
      refreshRefund, simulateRefund, disableRefundPolicy } = await import("../src/services/metier/financialRefundService");
    await Promise.all([FinancialRefund.init(), RefundPolicy.init()]);
    await Setting.getDefault();
    const seller = await User.create({ email: "seller@refund.invalid", password: "test", role: "vendeur" });
    const sellerId = String(seller._id), client = String(new mongoose.Types.ObjectId());
    async function orderWithEvidence(confirmed = true) {
      const depositId = randomUUID();
      const order = await Order.create({ phoneNumber: "243812345678", units: 1, price: 100, currency: "USD",
        network: "Airtel", offerId: "test", vendeurId: sellerId, vendeurName: "Test", clientId: client,
        depositId, status: "DELIVERED", depositPaymentStatus: "COMPLETED", paymentConfirmedAt: new Date(),
        settlementSnapshot: { saleAmount: 100, currency: "USD", rate: 1, baseCurrency: "USD",
          baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } });
      if (confirmed) await CabupayFeeEvent.create({ _id: randomUUID().replace(/-/g, "").padEnd(64, "0"),
        kind: "deposit", transactionId: depositId, reference: String(order._id), state: "completed",
        payload: { level: "confirmed", totals: [{ currency: "USD", amount: "0" }] } });
      return order;
    }
    const policyInput = { deadlineHours: 48, allowDelivered: true, evidenceRequired: true,
      commission: "reverse_full", insufficientFunds: "block", originalFees: "verified_zero",
      refundFees: "verified_zero", capabilityReference: "TEST-CONTRACT" };
    const order = await orderWithEvidence();
    const orderId = String(order._id);
    await t.test("aucune politique implicite et validation explicite", async () => {
      await assert.rejects(simulateRefund(orderId), /Aucune politique/);
      await assert.rejects(createRefundPolicy({}, "admin"), /explicites/);
      const policy = await createRefundPolicy(policyInput, "admin");
      await assert.rejects(activateRefundPolicy(String(policy._id), "admin", ""), /Confirmation/);
      await activateRefundPolicy(String(policy._id), "admin", "ACTIVER");
      assert.equal(await RefundPolicy.countDocuments({ state: "active" }), 1);
      const unconfirmed = await createRefundPolicy({ ...policyInput, capabilityReference: "UNCONFIRMED" }, "admin");
      await assert.rejects(activateRefundPolicy(String(unconfirmed._id), "admin", "ACTIVER"), /non confirmée/);
      const replacement = await createRefundPolicy({ ...policyInput, deadlineHours: 72 }, "admin");
      await activateRefundPolicy(String(replacement._id), "admin", "ACTIVER");
      assert.equal(await RefundPolicy.countDocuments({ state: "active" }), 1);
      assert.equal((await RefundPolicy.findById(policy._id))!.get("state"), "retired");
      const historical = await orderWithEvidence(false);
      await assert.rejects(simulateRefund(String(historical._id)), /Frais initiaux/);
      await Order.deleteOne({ _id: historical._id });
      await assert.rejects(requestRefund(orderId, "other", "client", "Motif", "preuve"), /accessible/);
      await assert.rejects(requestRefund(orderId, client, "client", "Motif"), /Justificatif/);
    });
    const refund = await requestRefund(orderId, client, "client", "Motif", "preuve");
    const rid = String(refund._id);
    await t.test("une seule demande et une réservation concurrente", async () => {
      await assert.rejects(requestRefund(orderId, client, "client", "Motif", "preuve"), /existe déjà/);
      const results = await Promise.allSettled([1, 2].map(() => decideRefund(rid, "admin", "approve", "APPROUVER")));
      assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
      await withWithdrawalReservation("vendeur:" + sellerId, async (_session, balance) => {
        assert.equal(balance.available, 0);
      });
      assert.equal((await availableForReservation("cabunet")).available, 0);
      assert.equal((await Order.findById(orderId))!.status, "DELIVERED");
      const report = reconcile({ orders: [await Order.findById(orderId).lean()], withdrawals: [], openings: [],
        refunds: [await FinancialRefund.findById(rid).lean()], sellers: [sellerId], fees: [],
        setting: await Setting.findOne().lean() }, {});
      assert.equal(report.refunds[0].reserved, true);
      assert.equal(report.sellerBalances[0].reserved, 90);
      assert.equal(report.platformBalance?.reserved, 10);
    });
    let posts = 0;
    let gatewayId = randomUUID();
    let gatewayStatus = "UNKNOWN";
    const gatewayPost = t.mock.method(axios, "post", async (url: string) => {
      if (url.endsWith("/initiate")) { posts++; throw new Error("Réponse perdue"); }
      return { data: { applicationId: "CABUNETS", clientReference: rid, depositId: order.depositId,
        currency: "USD", amount: "100", refundId: gatewayId, status: gatewayStatus, reviewRequired: false } } as any;
    });
    await t.test("une réponse perdue maintient les fonds et interdit un second envoi", async () => {
      await assert.rejects(executeRefund(rid, "admin", ""), /Confirmation/);
      assert.equal((await executeRefund(rid, "admin", "REMBOURSER"))!.get("state"), "UNKNOWN");
      await assert.rejects(executeRefund(rid, "admin", "REMBOURSER"), /déjà transmis/);
      assert.equal(posts, 1);
      assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
      await refreshRefund(rid);
      assert.equal((await FinancialRefund.findById(rid))!.get("state"), "UNKNOWN");
    });
    await t.test("notification falsifiée, signature et rejeu", async () => {
      process.env.CABUPAY_WEBHOOK_SECRET = "synthetic-webhook-secret-".repeat(3);
      const { default: routes } = await import("../src/routes/metier/financialRefundRoutes");
      const app = express();
      app.use(express.json({ verify: (req, _res, body) => { (req as any).rawCabupayBody = Buffer.from(body); } }));
      app.use("/api/refunds", routes);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>(resolve => server.on("listening", resolve));
      try {
        const address = server.address() as import("net").AddressInfo;
        const route = "/api/refunds/cabupay-callback";
        const body = JSON.stringify({ operation: "refund", applicationId: "CABUNETS", clientReference: rid,
          depositId: order.depositId, refundId: gatewayId, status: "COMPLETED" });
        const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
        const signature = "v1=" + createHmac("sha256", process.env.CABUPAY_WEBHOOK_SECRET)
          .update("POST\n" + route + "\n" + timestamp + "\n" + nonce + "\n").update(body).digest("hex");
        const send = (payload: string) => fetch("http://127.0.0.1:" + address.port + route, {
          method: "POST", headers: { "Content-Type": "application/json", "x-cabupay-timestamp": timestamp,
            "x-cabupay-nonce": nonce, "x-cabupay-signature": signature }, body: payload });
        assert.equal((await send(body + " ")).status, 401);
        assert.equal((await send(body)).status, 202);
        assert.equal((await send(body)).status, 409);
        assert.equal((await Order.findById(orderId))!.status, "DELIVERED");
        assert.equal((await FinancialRefund.findById(rid))!.get("checkRequested"), true);
      } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    });
    await t.test("confirmation idempotente et absence de double débit", async () => {
      gatewayStatus = "COMPLETED";
      await refreshRefund(rid); await refreshRefund(rid);
      assert.equal((await Order.findById(orderId))!.status, "REFUNDED");
      assert.equal((await FinancialRefund.findById(rid))!.get("state"), "COMPLETED");
      assert.equal(await Notification.countDocuments({ title: "Remboursement de commande" }), 2);
      assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
      assert.equal(posts, 1);
      gatewayStatus = "FAILED";
      await refreshRefund(rid);
      assert.equal((await FinancialRefund.findById(rid))!.get("reviewRequired"), true);
      assert.equal((await Order.findById(orderId))!.status, "REFUNDED");
      await disableRefundPolicy("admin", "DÉSACTIVER");
      await assert.rejects(simulateRefund(orderId), /Aucune politique/);
    });
    await t.test("fonds plateforme insuffisants et course avec un retrait vendeur", async () => {
      const active = await createRefundPolicy(policyInput, "admin");
      await activateRefundPolicy(String(active._id), "admin", "ACTIVER");
      const other = await orderWithEvidence();
      const otherRefund = await requestRefund(String(other._id), client, "client", "Motif", "preuve");
      const methodPayment = { type: "Momo" as const, number: "243812345678", intitule: "Test" };
      const makeWithdrawal = (type: "cabunet" | "vendeur", amount: number) => ({
        type, ...(type === "vendeur" ? { vendeurId: seller._id } : {}), amount, currency: "USD",
        status: "ACCEPTED", methodPayment, financialSnapshot: { amount, currency: "USD",
          baseCurrency: "USD", rate: 1, baseAmount: amount, recordedAt: new Date() }
      });
      const platformWithdrawal = await withWithdrawalReservation("cabunet", async session =>
        (await Retrait.create([makeWithdrawal("cabunet", 10)], { session }))[0]);
      await assert.rejects(decideRefund(String(otherRefund._id), "admin", "approve", "APPROUVER"), /insuffisants/);
      await Retrait.deleteOne({ _id: platformWithdrawal._id });
      const race = await Promise.allSettled([
        decideRefund(String(otherRefund._id), "admin", "approve", "APPROUVER"),
        withWithdrawalReservation("vendeur:" + sellerId, async (session, balance) => {
          if (balance.available < 90) throw new Error("Fonds réservés");
          return (await Retrait.create([makeWithdrawal("vendeur", 90)], { session }))[0];
        })
      ]);
      assert.equal(race.filter(x => x.status === "fulfilled").length, 1);
      if (race[1].status === "fulfilled") {
        await Retrait.deleteOne({ _id: race[1].value._id });
        await decideRefund(String(otherRefund._id), "admin", "approve", "APPROUVER");
      }
      const otherId = String(otherRefund._id);
      await executeRefund(otherId, "admin", "REMBOURSER");
      gatewayId = randomUUID(); gatewayStatus = "FAILED";
      // The simulated gateway response must refer to this second order.
      gatewayPost.mock.mockImplementation(async () => ({ data: { applicationId: "CABUNETS", clientReference: otherId,
        depositId: other.depositId, currency: "USD", amount: "100", refundId: gatewayId, status: "FAILED" } }) as any);
      await refreshRefund(otherId);
      assert.equal((await FinancialRefund.findById(otherId))!.get("state"), "FAILED");
      assert.equal((await Order.findById(other._id))!.status, "DELIVERED");
      assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 90);
    });
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
