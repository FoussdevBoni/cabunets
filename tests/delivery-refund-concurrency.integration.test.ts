import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import axios from "axios";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("S05 : livraison et réservations de remboursement sous les mêmes verrous", { timeout: 360000 }, async t => {
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 90000 }] });
  try {
    await mongoose.connect(repl.getUri("delivery_refund_race"));
    process.env.CABUPAY_URL = "https://cabupay.invalid/v1";
    process.env.CABUPAY_API_KEY = "a".repeat(40);
    process.env.CABUPAY_REFUND_CALLBACK_URL = "https://cabunets.invalid/api/refunds/cabupay-callback";
    process.env.CABUPAY_APP_ID = "CABUNETS";
    const { Order } = await import("../src/models/Order");
    const { default: User } = await import("../src/models/User");
    const { Setting } = await import("../src/models/Setting");
    const { FinancialRefund, RefundPolicy } = await import("../src/models/FinancialRefund");
    const { RefundOperation } = await import("../src/models/RefundOperation");
    const { RefundAdjustment } = await import("../src/models/RefundAdjustment");
    const { CabupayFeeEvent } = await import("../src/services/metier/cabupayFeeEvidence");
    const refunds = await import("../src/services/metier/financialRefundService");
    const series = await import("../src/services/metier/refundSeriesService");
    const { orderService } = await import("../src/services/metier/orderService");
    const { availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    await Promise.all([Order.init(), FinancialRefund.init(), RefundPolicy.init(), RefundOperation.init(), RefundAdjustment.init()]);
    await Setting.getDefault();
    const capability = { enabled: true, mode: "full", feeMode: "verified_zero", reference: "FULL",
      series: { reference: "SERIES", retryReference: "RETRY", partial: true, multiple: true,
        precision: { "AIRTEL_COD:USD": 2 } } };
    t.mock.method(axios, "get", async () => ({ data: capability }) as any);
    let sends = 0;
    let gatewayStatus = "COMPLETED";
    const gateway = new Map<string, { depositId: string; amount: string; refundId: string }>();
    t.mock.method(axios, "post", async (url: string, body: any) => {
      if (url.endsWith("/initiate")) {
        sends++;
        const record = { depositId: body.depositId, amount: body.amount, refundId: randomUUID() };
        gateway.set(body.clientReference, record);
        return { data: { ...record, clientReference: body.clientReference } } as any;
      }
      const reference = url.split("/").at(-2)!;
      const op: any = await RefundOperation.findById(reference).lean();
      const record = gateway.get(reference)!;
      return { data: { ...record, applicationId: "CABUNETS", clientReference: reference, currency: "USD",
        ...(op ? { seriesReference: op.dossierId } : {}), status: gatewayStatus, verifiedFinal: gatewayStatus !== "UNKNOWN",
        reviewRequired: false } } as any;
    });
    const policyInput = { deadlineHours: 48, allowDelivered: false, evidenceRequired: false,
      commission: "reverse_full", insufficientFunds: "block", originalFees: "verified_zero",
      refundFees: "verified_zero", capabilityReference: "FULL", seriesCapabilityReference: "SERIES",
      seriesRetryReference: "RETRY", seriesAllocation: "proportional_paid" };
    async function activate(allowDelivered: boolean) {
      const policy = await refunds.createRefundPolicy({ ...policyInput, allowDelivered }, "admin");
      await refunds.activateRefundPolicy(String(policy._id), "admin", "ACTIVER");
    }
    async function fixture() {
      const seller = await User.create({ email: randomUUID() + "@fixture.invalid", password: "test", role: "vendeur" });
      const sellerId = String(seller._id), clientId = String(new mongoose.Types.ObjectId());
      const depositId = randomUUID();
      const order = await Order.create({ phoneNumber: "243812345678", units: 1, price: 100, currency: "USD",
        network: "Airtel", correspondent: "AIRTEL_COD", offerId: "fixture", vendeurId: sellerId,
        vendeurName: "Vendeur fictif", clientId, depositId, status: "COMPLETED", depositPaymentStatus: "COMPLETED",
        paymentConfirmedAt: new Date(), commercialSnapshot: { rate: 10, commission: 10, sellerNet: 90, currency: "USD" },
        settlementSnapshot: { saleAmount: 100, currency: "USD", rate: 1, baseCurrency: "USD",
          baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } });
      await CabupayFeeEvent.create({ _id: randomUUID().replace(/-/g, "").padEnd(64, "0"), kind: "deposit",
        transactionId: depositId, reference: String(order._id), state: "completed",
        payload: { level: "confirmed", totals: [{ currency: "USD", amount: "0" }] } });
      return { id: String(order._id), sellerId, actor: { role: "vendeur", userId: sellerId } };
    }
    // Fonds plateforme fictifs disponibles pour couvrir les réservations de commission.
    const fundingSeller = await User.create({ email: "funding@fixture.invalid", password: "test", role: "vendeur" });
    await Order.create({ phoneNumber: "243812345678", units: 1, price: 1000, currency: "USD", network: "Airtel",
      offerId: "funding", vendeurId: String(fundingSeller._id), vendeurName: "Fictif", status: "COMPLETED",
      settlementSnapshot: { saleAmount: 1000, currency: "USD", rate: 1, baseCurrency: "USD",
        baseAmount: 1000, baseCommission: 1000, baseSellerNet: 0 } });
    const conflict = (e: any) => e.statusCode === 409;
    await activate(false);
    await t.test("un remboursement approuvé bloque la livraison puis se termine une seule fois", async () => {
      const f = await fixture();
      const r = await refunds.requestRefund(f.id, "admin", "admin", "Motif fictif");
      const rid = String(r._id);
      await refunds.decideRefund(rid, "admin", "approve", "APPROUVER");
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 0);
      await assert.rejects(orderService.deliverOrder(f.id, f.actor), conflict);
      await refunds.executeRefund(rid, "admin", "REMBOURSER");
      await refunds.refreshRefund(rid);
      await refunds.refreshRefund(rid);
      await assert.rejects(orderService.deliverOrder(f.id, f.actor), conflict);
      assert.equal((await Order.findById(f.id))!.status, "REFUNDED");
      assert.equal((await FinancialRefund.findById(rid))!.get("state"), "COMPLETED");
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 0);
      assert.equal(sends, 1);
    });
    await t.test("une série approuvée bloque la livraison et réserve seulement sa part", async () => {
      const f = await fixture();
      const r = await refunds.requestRefund(f.id, "admin", "admin", "Motif fictif", undefined, undefined, true);
      const rid = String(r._id);
      const op: any = await series.approveSeriesOperation(rid, "admin", { amount: "30", confirmation: "APPROUVER" });
      await assert.rejects(orderService.deliverOrder(f.id, f.actor), conflict);
      assert.equal((await Order.findById(f.id))!.refundSeriesActive, true);
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 63);
      await series.executeSeriesOperation(rid, "admin", "REMBOURSER");
      await series.refreshSeriesOperation(String(op._id));
      await series.refreshSeriesOperation(String(op._id));
      const saved = (await Order.findById(f.id))!;
      assert.equal(saved.refundFinancialStatus, "PARTIAL");
      assert.equal(saved.refundSeriesActive, true);
      await assert.rejects(orderService.deliverOrder(f.id, f.actor), conflict);
      assert.equal(await RefundAdjustment.countDocuments({ refundId: String(op._id) }), 1);
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 63);
    });
    await t.test("approbation et livraison simultanées respectent la politique interdisant la livraison préalable", async () => {
      const f = await fixture();
      const r = await refunds.requestRefund(f.id, "admin", "admin", "Motif fictif");
      const results = await Promise.allSettled([
        orderService.deliverOrder(f.id, f.actor), refunds.decideRefund(String(r._id), "admin", "approve", "APPROUVER")
      ]);
      assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
      const order = (await Order.findById(f.id))!, refund = (await FinancialRefund.findById(r._id))!;
      assert.ok((order.status === "DELIVERED" && refund.get("state") === "REQUESTED") ||
        (order.status === "COMPLETED" && refund.get("state") === "APPROVED"));
    });
    await t.test("approbation de série et livraison simultanées sont exclusives", async () => {
      const f = await fixture();
      const r = await refunds.requestRefund(f.id, "admin", "admin", "Motif fictif", undefined, undefined, true);
      const results = await Promise.allSettled([
        orderService.deliverOrder(f.id, f.actor),
        series.approveSeriesOperation(String(r._id), "admin", { amount: "30", confirmation: "APPROUVER" })
      ]);
      assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
      const order = (await Order.findById(f.id))!;
      assert.ok((order.status === "DELIVERED" && !order.refundSeriesActive) ||
        (order.status === "COMPLETED" && order.refundSeriesActive));
    });
    await t.test("un résultat incertain conserve le blocage jusqu’à l’échec vérifié", async () => {
      const f = await fixture();
      const r = await refunds.requestRefund(f.id, "admin", "admin", "Motif fictif");
      const rid = String(r._id);
      await refunds.decideRefund(rid, "admin", "approve", "APPROUVER");
      await refunds.executeRefund(rid, "admin", "REMBOURSER");
      gatewayStatus = "UNKNOWN";
      await refunds.refreshRefund(rid);
      await assert.rejects(orderService.deliverOrder(f.id, f.actor), conflict);
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 0);
      gatewayStatus = "FAILED";
      await refunds.refreshRefund(rid);
      await orderService.deliverOrder(f.id, f.actor);
      assert.equal((await Order.findById(f.id))!.status, "DELIVERED");
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 90);
      gatewayStatus = "COMPLETED";
    });
    await t.test("livraison répétée sans crédit supplémentaire et remboursement ultérieur autorisé", async () => {
      await activate(true);
      const f = await fixture();
      await Promise.all([orderService.deliverOrder(f.id, f.actor), orderService.deliverOrder(f.id, f.actor)]);
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 90);
      const r = await refunds.requestRefund(f.id, "admin", "admin", "Motif fictif");
      await refunds.decideRefund(String(r._id), "admin", "approve", "APPROUVER");
      await refunds.executeRefund(String(r._id), "admin", "REMBOURSER");
      await refunds.refreshRefund(String(r._id));
      assert.equal((await Order.findById(f.id))!.status, "REFUNDED");
      assert.equal((await availableForReservation("vendeur:" + f.sellerId)).available, 0);
    });
  } finally {
    await mongoose.disconnect();
    await repl.stop();
  }
});
