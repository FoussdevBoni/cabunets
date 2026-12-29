import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import axios from "axios";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("B5.2 : série isolée, réservations, échec et reprise explicite", { timeout: 360000 }, async t => {
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 90000 }] });
  try {
    await mongoose.connect(repl.getUri("series_isolated"));
    process.env.CABUPAY_URL = "https://cabupay.invalid/v1";
    process.env.CABUPAY_API_KEY = "a".repeat(40);
    process.env.CABUPAY_REFUND_CALLBACK_URL = "https://cabunets.invalid/api/refunds/cabupay-callback";
    process.env.CABUPAY_APP_ID = "CABUNETS";
    const { default: User } = await import("../src/models/User");
    const { Order } = await import("../src/models/Order");
    const { Setting } = await import("../src/models/Setting");
    const { FinancialRefund, RefundPolicy } = await import("../src/models/FinancialRefund");
    const { RefundOperation } = await import("../src/models/RefundOperation");
    const { RefundAdjustment } = await import("../src/models/RefundAdjustment");
    const { CabupayFeeEvent } = await import("../src/services/metier/cabupayFeeEvidence");
    const { availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    const svc = await import("../src/services/metier/financialRefundService");
    const series = await import("../src/services/metier/refundSeriesService");
    await Promise.all([FinancialRefund.init(), RefundPolicy.init(), RefundOperation.init(), RefundAdjustment.init()]);
    await Setting.getDefault();
    const seller = await User.create({ email: "series@fixture.invalid", password: "test", role: "vendeur" });
    const sellerId = String(seller._id), clientId = String(new mongoose.Types.ObjectId()), depositId = randomUUID();
    const order: any = await Order.create({ phoneNumber: "243812345678", units: 1, price: 100, currency: "USD",
      network: "Airtel", correspondent: "AIRTEL_COD", offerId: "test", vendeurId: sellerId, vendeurName: "Test",
      clientId, depositId, status: "COMPLETED", depositPaymentStatus: "COMPLETED", paymentConfirmedAt: new Date(),
      commercialSnapshot: { rate: 10, commission: 10, sellerNet: 90, currency: "USD" },
      settlementSnapshot: { saleAmount: 100, currency: "USD", rate: 1, baseCurrency: "USD",
        baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } });
    await CabupayFeeEvent.create({ _id: randomUUID().replace(/-/g, "").padEnd(64, "0"), kind: "deposit",
      transactionId: depositId, reference: String(order._id), state: "completed",
      payload: { level: "confirmed", totals: [{ currency: "USD", amount: "0" }] } });
    const capability: any = { enabled: true, mode: "full", feeMode: "verified_zero", reference: "FULL",
      series: { reference: "SERIES", retryReference: "RETRY", partial: true, multiple: true, precision: { "AIRTEL_COD:USD": 2 } } };
    t.mock.method(axios, "get", async () => ({ data: capability }) as any);
    const policy = await svc.createRefundPolicy({ deadlineHours: 48, allowDelivered: true, evidenceRequired: false,
      commission: "reverse_full", insufficientFunds: "block", originalFees: "verified_zero", refundFees: "verified_zero",
      capabilityReference: "FULL", seriesCapabilityReference: "SERIES", seriesRetryReference: "RETRY", seriesAllocation: "proportional_paid" }, "admin");
    await svc.activateRefundPolicy(String(policy._id), "admin", "ACTIVER");
    const dossier: any = await svc.requestRefund(String(order._id), "admin", "admin", "Motif", undefined, undefined, true);
    const did = String(dossier._id);
    let sends = 0, status = "COMPLETED", gatewayId = "";
    t.mock.method(axios, "post", async (url: string, body: any) => {
      if (url.endsWith("/initiate")) {
        sends++; gatewayId = randomUUID();
        return { data: { refundId: gatewayId, depositId, clientReference: body.clientReference } } as any;
      }
      const oid = url.split("/")[url.split("/").length - 2];
      const op: any = await RefundOperation.findById(oid).lean();
      return { data: { applicationId: "CABUNETS", clientReference: oid, seriesReference: did, depositId,
        currency: "USD", amount: op.amount, refundId: gatewayId, status, verifiedFinal: status !== "UNKNOWN" } } as any;
    });
    const preview: any = await series.approveSeriesOperation(did, "admin", { amount: "30" }, true);
    assert.equal(preview.remaining, "100.00"); assert.equal(await RefundOperation.countDocuments({}), 0);
    const cancelled: any = await series.approveSeriesOperation(did, "admin", { amount: "5", confirmation: "APPROUVER" });
    await series.cancelSeriesApproval(did, "admin", "ANNULER");
    assert.equal((await RefundOperation.findById(cancelled._id))!.get("state"), "CANCELLED");
    const approved: any = await series.approveSeriesOperation(did, "admin", { amount: "30", confirmation: "APPROUVER" });
    await assert.rejects(series.approveSeriesOperation(did, "admin", { amount: "10", confirmation: "APPROUVER" }));
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 63);
    await series.executeSeriesOperation(did, "admin", "REMBOURSER");
    status = "UNKNOWN"; await series.refreshSeriesOperation(String(approved._id));
    await assert.rejects(series.approveSeriesOperation(did, "admin", { amount: "10", confirmation: "APPROUVER" }));
    status = "COMPLETED"; await series.refreshSeriesOperation(String(approved._id));
    await series.refreshSeriesOperation(String(approved._id));
    assert.equal(await RefundAdjustment.countDocuments({}), 1);
    assert.equal((await Order.findById(order._id))!.refundFinancialStatus, "PARTIAL");
    await assert.rejects(series.approveSeriesOperation(did, "admin", { amount: "71", confirmation: "APPROUVER" }));
    const failed: any = await series.approveSeriesOperation(did, "admin", { amount: "20", confirmation: "APPROUVER" });
    await series.executeSeriesOperation(did, "admin", "REMBOURSER");
    status = "FAILED"; await series.refreshSeriesOperation(String(failed._id));
    await assert.rejects(series.approveSeriesOperation(did, "admin", { amount: "20", confirmation: "APPROUVER" }));
    const retry: any = await series.approveSeriesOperation(did, "admin", { amount: "20", confirmation: "APPROUVER", previousReference: String(failed._id) });
    await series.executeSeriesOperation(did, "admin", "REMBOURSER");
    status = "COMPLETED"; await series.refreshSeriesOperation(String(retry._id));
    const final: any = await series.approveSeriesOperation(did, "admin", { amount: "50", confirmation: "APPROUVER" });
    await series.executeSeriesOperation(did, "admin", "REMBOURSER"); await series.refreshSeriesOperation(String(final._id));
    assert.equal((await FinancialRefund.findById(did))!.get("completedAmount"), "100.00");
    assert.equal((await Order.findById(order._id))!.refundFinancialStatus, "FULL");
    assert.equal((await availableForReservation("vendeur:" + sellerId)).available, 0);
    assert.equal(await RefundAdjustment.countDocuments({}), 3); assert.equal(sends, 4);
    await assert.rejects(series.approveSeriesOperation(did, "admin", { amount: "1", confirmation: "APPROUVER" }));
    capability.feeMode = "verified_fixed"; capability.fees = { USD: "1" };
    const feePolicy = await svc.createRefundPolicy({ deadlineHours: 48, allowDelivered: true, evidenceRequired: false,
      commission: "reverse_full", insufficientFunds: "platform_advance", originalFees: "platform_covers",
      refundFees: "contract_fixed", refundFeeShares: { seller: 60, platform: 40 }, capabilityReference: "FULL",
      seriesCapabilityReference: "SERIES", seriesAllocation: "proportional_paid" }, "admin");
    await svc.activateRefundPolicy(String(feePolicy._id), "admin", "ACTIVER");
    const secondDeposit = randomUUID();
    const second: any = await Order.create({ phoneNumber: "243812345678", units: 1, price: 100, currency: "USD",
      network: "Airtel", correspondent: "AIRTEL_COD", offerId: "test", vendeurId: sellerId, vendeurName: "Test",
      clientId, depositId: secondDeposit, status: "COMPLETED", depositPaymentStatus: "COMPLETED", paymentConfirmedAt: new Date(),
      commercialSnapshot: { rate: 10, commission: 10, sellerNet: 90, currency: "USD" },
      financialFeeSnapshot: { kind: "payment", currency: "USD", principal: "100", estimatedFee: "5",
        parts: { client: "2", seller: "1", platform: "2" }, customerTotal: "102", sellerNet: "89", platformNet: "8" },
      settlementSnapshot: { saleAmount: 100, currency: "USD", rate: 1, baseCurrency: "USD",
        baseAmount: 97, baseCommission: 8, baseSellerNet: 89 } });
    await CabupayFeeEvent.create({ _id: randomUUID().replace(/-/g, "").padEnd(64, "0"), kind: "deposit",
      transactionId: secondDeposit, reference: String(second._id), state: "completed",
      payload: { level: "confirmed", totals: [{ currency: "USD", amount: "5" }] } });
    await Order.create({ phoneNumber: "243812345678", units: 1, price: 100, currency: "USD", network: "Airtel",
      offerId: "seed", vendeurId: sellerId, vendeurName: "Test", clientId, status: "COMPLETED",
      settlementSnapshot: { saleAmount: 100, currency: "USD", rate: 1, baseCurrency: "USD",
        baseAmount: 100, baseCommission: 100, baseSellerNet: 0 } });
    const { default: Retrait } = await import("../src/models/Retrait");
    await Retrait.create({ type: "vendeur", vendeurId: sellerId, amount: 80, currency: "USD", status: "COMPLETED",
      methodPayment: { type: "Momo", number: "243812345678", intitule: "Test" },
      financialSnapshot: { amount: 80, currency: "USD", baseCurrency: "USD", rate: 1, baseAmount: 80, recordedAt: new Date() } });
    const dossier2: any = await svc.requestRefund(String(second._id), "admin", "admin", "Motif", undefined, undefined, true);
    const did2 = String(dossier2._id);
    // La réponse simulée utilise le dépôt du dossier courant.
    let currentOperation = "", conflict = false;
    t.mock.restoreAll();
    t.mock.method(axios, "get", async () => ({ data: capability }) as any);
    t.mock.method(axios, "post", async (url: string, body: any) => {
      if (url.endsWith("/initiate")) { currentOperation = body.clientReference; gatewayId = randomUUID();
        return { data: { refundId: gatewayId, depositId: secondDeposit, clientReference: currentOperation } } as any; }
      const op: any = await RefundOperation.findById(currentOperation).lean();
      return { data: { applicationId: "CABUNETS", clientReference: currentOperation, seriesReference: did2,
        depositId: secondDeposit, currency: "USD", amount: op.amount, refundId: gatewayId,
        status: "COMPLETED", verifiedFinal: true, reviewRequired: conflict } } as any;
    });
    const feeOp: any = await series.approveSeriesOperation(did2, "admin", { amount: "51", confirmation: "APPROUVER" });
    assert.ok(feeOp.allocation.debt > 0);
    await series.executeSeriesOperation(did2, "admin", "REMBOURSER"); await series.refreshSeriesOperation(String(feeOp._id));
    const proof = { amount: "1", currency: "USD", documentHash: "a".repeat(64), sourceReference: "fee",
      confirmation: "CONFIRMER LES FRAIS" };
    await series.confirmSeriesFee(String(feeOp._id), "admin", proof, false);
    await series.confirmSeriesFee(String(feeOp._id), "admin", proof, false);
    await series.confirmSeriesFee(String(feeOp._id), "admin", { amount: "2.5", currency: "USD",
      documentHash: "b".repeat(64), sourceReference: "initial", confirmation: "CONFIRMER LA RESTITUTION" }, true);
    const feeAdjustment: any = await RefundAdjustment.findOne({ refundId: String(feeOp._id) }).lean();
    assert.equal(feeAdjustment.pendingSellerFee, 0); assert.equal(feeAdjustment.platformCredit, 2.5);
    const nextFee: any = await series.approveSeriesOperation(did2, "admin", { amount: "51", confirmation: "APPROUVER" });
    assert.ok(nextFee.allocation.debt > 0);
    await series.executeSeriesOperation(did2, "admin", "REMBOURSER"); await series.refreshSeriesOperation(String(nextFee._id));
    const debts: any[] = await RefundAdjustment.find({ sellerId, debtInitial: { $gt: 0 } }).lean();
    assert.equal(debts.length, 2);
    conflict = true; currentOperation = String(feeOp._id);
    gatewayId = String((await RefundOperation.findById(feeOp._id))!.get("gatewayId"));
    await series.refreshSeriesOperation(currentOperation);
    await assert.rejects(availableForReservation("vendeur:" + sellerId), /contradictoires/);
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
