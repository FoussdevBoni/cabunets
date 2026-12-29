import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import axios from "axios";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("B5.1 : frais, avance, preuve et récupération", { timeout: 240000 }, async t => {
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 90000 }] });
  try {
    await mongoose.connect(repl.getUri("refund_b51_test"));
    process.env.CABUPAY_URL = "https://cabupay.invalid/v1";
    process.env.CABUPAY_API_KEY = "a".repeat(40);
    process.env.CABUPAY_REFUND_CALLBACK_URL = "https://cabunets.invalid/api/refunds/cabupay-callback";
    process.env.CABUPAY_APP_ID = "CABUNETS";
    const { default: User } = await import("../src/models/User");
    const { default: Retrait } = await import("../src/models/Retrait");
    const { Order } = await import("../src/models/Order");
    const { Setting } = await import("../src/models/Setting");
    const { RefundAdjustment } = await import("../src/models/RefundAdjustment");
    const { FinancialRefund, RefundPolicy } = await import("../src/models/FinancialRefund");
    const { CabupayFeeEvent } = await import("../src/services/metier/cabupayFeeEvidence");
    const { availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    const svc = await import("../src/services/metier/financialRefundService");
    await Promise.all([RefundAdjustment.init(), FinancialRefund.init(), RefundPolicy.init()]);
    await Setting.getDefault();
    const seller = await User.create({ email: "b51@refund.invalid", password: "test", role: "vendeur" });
    const sellerId = String(seller._id), client = String(new mongoose.Types.ObjectId());
    const capability = { enabled: true, mode: "full", feeMode: "verified_fixed", reference: "TEST-FIXED", fees: { USD: "5" } };
    t.mock.method(axios, "get", async () => ({ data: capability }) as any);
    async function sale(price: number, commission: number, withFees = false) {
      const depositId = randomUUID(), fee = withFees ? 5 : 0;
      const sellerNet = price - commission - (withFees ? 1 : 0);
      const platformNet = commission - (withFees ? 2 : 0);
      const order = await Order.create({ phoneNumber: "243812345678", units: 1, price, currency: "USD",
        network: "Airtel", offerId: "test", vendeurId: sellerId, vendeurName: "Test", clientId: client,
        depositId, status: "COMPLETED", depositPaymentStatus: "COMPLETED", paymentConfirmedAt: new Date(),
        commercialSnapshot: { rate: commission * 100 / price, commission, sellerNet: price - commission, currency: "USD" },
        ...(withFees ? { financialFeeSnapshot: { kind: "payment", currency: "USD", principal: String(price),
          estimatedFee: "5", parts: { client: "2", seller: "1", platform: "2" }, customerTotal: String(price + 2),
          sellerNet: String(sellerNet), platformNet: String(platformNet) } } : {}),
        settlementSnapshot: { saleAmount: price, currency: "USD", rate: 1, baseCurrency: "USD",
          baseAmount: sellerNet + platformNet, baseCommission: platformNet, baseSellerNet: sellerNet } });
      await CabupayFeeEvent.create({ _id: randomUUID().replace(/-/g, "").padEnd(64, "0"), kind: "deposit",
        transactionId: depositId, reference: String(order._id), state: "completed",
        payload: { level: "confirmed", totals: [{ currency: "USD", amount: String(fee) }] } });
      return order;
    }
    const order = await sale(100, 10, true);
    await sale(100, 100);
    await Retrait.create({ type: "vendeur", vendeurId: seller._id, amount: 80, currency: "USD", status: "COMPLETED",
      methodPayment: { type: "Momo", number: "243812345678", intitule: "Test" },
      financialSnapshot: { amount: 80, currency: "USD", baseCurrency: "USD", rate: 1, baseAmount: 80, recordedAt: new Date() } });
    const input = { deadlineHours: 48, allowDelivered: true, evidenceRequired: false, commission: "reverse_full",
      insufficientFunds: "platform_advance", originalFees: "platform_covers", refundFees: "contract_fixed",
      refundFeeShares: { seller: 60, platform: 40 }, capabilityReference: "TEST-FIXED" };
    const policy = await svc.createRefundPolicy(input, "admin");
    await svc.activateRefundPolicy(String(policy._id), "admin", "ACTIVER");
    const sim = await svc.simulateRefund(String(order._id));
    assert.equal(sim.amount, 102); assert.equal(sim.estimatedRefundFee, "5");
    assert.equal(sim.funding?.debt, 83); assert.equal(sim.funding?.platformReserve, 98);
    const refund = await svc.requestRefund(String(order._id), client, "client", "Motif");
    const rid = String(refund._id), gatewayId = randomUUID();
    await svc.decideRefund(rid, "admin", "approve", "APPROUVER");
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
    let sent = 0;
    t.mock.method(axios, "post", async (url: string, data: any) => {
      if (url.endsWith("/initiate")) { sent++; assert.equal(data.amount, "102"); return { data: {
        refundId: gatewayId, depositId: order.depositId, clientReference: rid } } as any; }
      return { data: { applicationId: "CABUNETS", clientReference: rid, depositId: order.depositId,
        currency: "USD", amount: "102", refundId: gatewayId, status: "COMPLETED" } } as any;
    });
    await svc.executeRefund(rid, "admin", "REMBOURSER");
    await svc.refreshRefund(rid); await svc.refreshRefund(rid);
    assert.equal(sent, 1);
    const adjustment: any = await RefundAdjustment.findOne({ refundId: rid }).lean();
    assert.equal(adjustment.debtInitial, 83); assert.equal(adjustment.platformDebit, 88);
    assert.equal(adjustment.pendingSellerFee, 3); assert.equal(adjustment.pendingPlatformFee, 2);
    await svc.confirmRefundFee(rid, "admin", { amount: "5", currency: "USD", documentHash: "a".repeat(64),
      sourceReference: "TEST-STATEMENT", confirmation: "CONFIRMER LES FRAIS" });
    assert.equal((await FinancialRefund.findById(rid))!.get("confirmedRefundFee"), "5");
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
    await sale(50, 5);
    await Promise.all([svc.recoverNextRefundDebt(), svc.recoverNextRefundDebt()]);
    const recovered: any = await RefundAdjustment.findOne({ refundId: rid }).lean();
    assert.equal(recovered.recovered, 45); assert.equal(recovered.recoveries.length, 1);
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
    await sale(50, 5); await svc.recoverNextRefundDebt();
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 7);
    const beforeRestitution = (await availableForReservation("cabunet")).available;
    const restitution = { amount: "2", currency: "USD", documentHash: "c".repeat(64),
      sourceReference: "TEST-RESTITUTION", confirmation: "CONFIRMER LA RESTITUTION" };
    await svc.confirmInitialFeeRestitution(rid, "admin", restitution);
    await svc.confirmInitialFeeRestitution(rid, "admin", restitution);
    assert.equal((await availableForReservation("cabunet")).available, beforeRestitution + 2);
    assert.equal((await FinancialRefund.findById(rid))!.get("initialFeeRestitution"), "confirmed:2");
    const lossPolicy = await svc.createRefundPolicy({ ...input, insufficientFunds: "platform_loss",
      originalFees: "split", originalFeeSellerPercent: 40, commission: "retain_net" }, "admin");
    await svc.activateRefundPolicy(String(lossPolicy._id), "admin", "ACTIVER");
    const second = await sale(100, 10, true);
    const lossSimulation = await svc.simulateRefund(String(second._id));
    assert.equal(lossSimulation.funding?.deficit, 6); assert.equal(lossSimulation.funding?.debt, 0);
    assert.equal(lossSimulation.funding?.platformReserve, 11);
    const loss = await svc.requestRefund(String(second._id), client, "client", "Motif");
    await svc.decideRefund(String(loss._id), "admin", "approve", "APPROUVER");
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
    await svc.decideRefund(String(loss._id), "admin", "reject", "REFUSER");
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 96);
    await svc.confirmRefundFee(rid, "admin", { amount: "6", currency: "USD", documentHash: "b".repeat(64),
      sourceReference: "CONFLICT", confirmation: "CONFIRMER LES FRAIS" });
    await assert.rejects(availableForReservation("vendeur:" + sellerId), /contradictoires/);
    await assert.rejects(availableForReservation("cabunet"), /contradictoires/);
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
