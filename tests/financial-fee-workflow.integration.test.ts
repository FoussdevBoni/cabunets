import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { randomUUID } from "crypto";
import type { FeePolicy } from "../src/services/metier/financialFeeEngine";

test("B4-F synthetic policy lifecycle, checkout and withdrawal accounting", { timeout: 600000 }, async t => {
  process.env.NODE_ENV = "test";
  process.env.CABUPAY_APP_ID = "CABUNETS";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }],
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  try {
    const uri = repl.getUri("b4f_isolated");
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
    await mongoose.connect(uri);
    const axios = (await import("axios")).default;
    axios.defaults.adapter = async () => { throw new Error("External network disabled"); };
    const { changePolicies, readPolicies } = await import("../src/services/metier/financialFeePolicies");
    const { Setting } = await import("../src/models/Setting");
    const User = (await import("../src/models/User")).default;
    const { Vendeur } = await import("../src/models/Vendeur");
    const { Offre } = await import("../src/models/Offre");
    const { Order } = await import("../src/models/Order");
    const Retrait = (await import("../src/models/Retrait")).default;
    const { orderService } = await import("../src/services/metier/orderService");
    const { retraitService } = await import("../src/services/metier/retraitService");
    const { applyOrderPayment } = await import("../src/services/metier/orderPaymentLifecycle");
    const { OrderNotificationService } = await import("../src/services/metier/orderNotificationService");
    const { cabupayPaymentService } = await import("../src/services/providers/cabupayPaymentService");
    const { cabupayPayoutService } = await import("../src/services/providers/cabupayPayoutService");
    const { withdrawalQuote, availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    const { paymentFeeQuote, withdrawalFeeQuote } = await import("../src/services/metier/financialFeeQuotes");
    t.mock.method(OrderNotificationService, "sendWhatsAppNotification", async () => undefined as any);
    const { applyVerifiedWithdrawal } = await import("../src/services/metier/withdrawalFinalization");
    const { storeFeeEvent, processNextFeeEvent } = await import("../src/services/metier/cabupayFeeEvidence");
    const { feeMonitoring } = await import("../src/services/metier/financialFeeMonitoring");
    const { reconcile } = await import("../src/services/metier/financialReconciliationEngine");
    let deposits = 0, payouts = 0, expectedPayout = "10";
    t.mock.method(cabupayPaymentService, "createDeposit", async (dto: any) => {
      deposits++; assert.equal(dto.amount, "101.00");
      return { success: true, data: { depositId: "00000000-0000-4000-8000-000000000001", status: "PENDING" } } as any;
    });
    t.mock.method(cabupayPayoutService, "initiatePayout", async (dto: any) => {
      payouts++; assert.equal(dto.amount, expectedPayout);
      return { success: true, data: { payoutId: randomUUID(), status: "ACCEPTED" } } as any;
    });
    const setting = await Setting.create({ commissionRate: 10, baseCurrency: "USD", defaultDisplayCurrency: "USD",
      exchangeRates: [{ currency: "USD", rate: 1, isActive: true }, { currency: "CDF", rate: 100, isActive: true }] });
    const seller = await User.create({ email: "seller@b4f.invalid", password: "TestPassword123", role: "vendeur" });
    await Vendeur.create({ _id: seller._id, whatsappNumber: "+243820000001", paymentAmount: 0 });
    const offer = await Offre.create({ vendeurId: seller._id, vendeurName: "Test", network: "Airtel",
      priceFC: 10000, priceUSD: 100, units: 100 });
    const rules = (["payment", "withdrawal"] as const).map(kind => ({
      provider: "PAWAPAY", country: "COD", operator: "AIRTEL_COD", currency: "USD", kind,
      from: "2020-01-01T00:00:00.000Z", until: null, source: "synthetic", sourceRef: "fixture",
      verification: "contract" as const, basis: "principal" as const, rounding: "half_up" as const, taxPercent: "0",
      tiers: [{ from: "0", until: null, fixed: "0", percent: "2", min: null, max: null }]
    }));
    const policy: FeePolicy = { rules, payment: { client: 50, seller: 25, platform: 25 },
      withdrawal: { shares: { seller: 70, platform: 30 }, mode: "A" } };
    const change = async (action: any, id?: string, extra: any = {}) =>
      changePolicies({ revision: (await readPolicies()).revision, action, id, reason: "test", ...extra }, "test-admin");
    let store = await change("create", undefined, { policy });
    const id = store.versions[0].id;
    assert.equal(store.activeId, null);
    await assert.rejects(changePolicies({ revision: 0, action: "create", policy, reason: "test" }, "test-admin"));
    await change("validate", id);
    await assert.rejects(change("activate", id));
    store = await change("activate", id, { confirmation: "ACTIVER" });
    assert.equal(store.activeId, id);
    const q = (await paymentFeeQuote(String(offer._id), "USD", "AIRTEL_COD"))!;
    assert.equal(q.customerTotal, "101.00");
    const payload = { offerId: String(offer._id), vendeurId: String(seller._id), vendeurName: "Test",
      phoneNumber: "+243820000002", paymentPhone: "+243820000002", currency: "USD", price: 100, units: 100,
      network: "Airtel", correspondent: "AIRTEL_COD", country: "COD", feeQuoteId: q.id };
    await assert.rejects(orderService.createOrder({ ...payload, feeQuoteId: "stale" }, "b4f-invalid-key-001"));
    for (const [i, change] of [{ price: 99 }, { currency: "CDF" }, { correspondent: "ORANGE_COD" },
      { feeQuoteId: q.id.slice(0, -1) + (q.id.endsWith("0") ? "1" : "0") }].entries()) {
      await assert.rejects(orderService.createOrder({ ...payload, ...change }, "b4f-tampered-key-00" + i));
    }
    const created = await orderService.createOrder(payload, "b4f-valid-key-00001");
    await orderService.createOrder(payload, "b4f-valid-key-00001");
    assert.equal(deposits, 1);
    await applyOrderPayment(String(created.order._id), "COMPLETED", { depositId: "00000000-0000-4000-8000-000000000001" });
    const paid = await Order.findById(created.order._id).lean();
    assert.equal(paid?.settlementSnapshot?.baseSellerNet, 89.5);
    assert.equal(paid?.settlementSnapshot?.baseCommission, 9.5);
    const wq = (await withdrawalFeeQuote({ amount: 10, currency: "USD", correspondent: "AIRTEL_COD", owner: "vendeur" })).quote!;
    assert.equal(wq.walletDebit, "10.14");
    const request = await retraitService.createRetrait({ vendeurId: seller._id, amount: 10, currency: "USD",
      correspondent: "AIRTEL_COD", methodPayment: { type: "Momo", number: "+243820000001", intitule: "Test" } },
      withdrawalQuote(setting, "USD").quoteId, "b4f-withdrawal-key-001", String(seller._id), wq.id);
    await retraitService.validateRetrait(String(request.data.retrait._id));
    assert.equal(payouts, 1);
    const saved = await Retrait.findById(request.data.retrait._id).lean();
    assert.equal(saved?.financialSnapshot?.baseAmount, 10.14);
    assert.equal(saved?.financialFeeSnapshot?.platformFeeBase, 0.06);
    const platform = await availableForReservation("cabunet");
    assert.equal(Math.round(platform.available * 100), 944);
    const finish = async (w: any, status: "COMPLETED" | "FAILED") => applyVerifiedWithdrawal({
      clientReference: String(w._id), payoutId: w.payoutId, amount: String(w.amount), currency: w.currency,
      status, resolution: "provider_final"
    });
    const accepted = await Retrait.findById(request.data.retrait._id);
    assert.equal(await finish(accepted, "COMPLETED"), 200);
    assert.equal(await finish(accepted, "COMPLETED"), 200);
    assert.equal((await Retrait.findById(accepted!._id))?.soldeWalletApres, 79.36);

    const event = { eventType: "financial_fees.updated", eventId: "a".repeat(64), applicationId: "CABUNETS",
      operation: "deposit", clientReference: String(created.order._id), depositId: "00000000-0000-4000-8000-000000000001",
      principal: "101", principalCurrency: "USD", wallet: { country: "COD", currency: "USD", provider: "AIRTEL_COD" },
      level: "confirmed", source: "reviewed_statement", sourceRef: "synthetic-statement",
      documentHash: "b".repeat(64), lineRef: "line-1", periodStart: "2026-01-01", periodEnd: "2026-01-01",
      observedAt: new Date().toISOString(), conditions: "synthetic", totals: [{ currency: "USD", amount: "2.50" }],
      components: [{ category: "operator", currency: "USD", amount: "2.50" }], componentsComplete: true };
    const originalOrder = await Order.findById(created.order._id).lean();
    await storeFeeEvent("deposit", event); await storeFeeEvent("deposit", event);
    assert.equal(await processNextFeeEvent(), true);
    const monitoring = await feeMonitoring("deposit");
    assert.equal(monitoring.items.find(x => x.id === String(created.order._id))?.review, true);
    const feeModel = (await import("../src/services/metier/cabupayFeeEvidence")).CabupayFeeEvent;
    const evidence = await feeModel.find().lean();
    const report = reconcile({ orders: [originalOrder], withdrawals: [], openings: [], sellers: [String(seller._id)],
      fees: evidence, setting: setting.toObject() }, {});
    assert.ok(report.issues.some(i => i.category === "fee_difference"));
    await storeFeeEvent("deposit", { ...event, eventId: "c".repeat(64), depositId: randomUUID() });
    await processNextFeeEvent();
    assert.equal((await feeMonitoring("deposit")).items[0].evidence, "conflict");
    assert.deepEqual(await Order.findById(created.order._id).lean(), originalOrder);

    const competingPolicy = structuredClone(policy);
    competingPolicy.withdrawal = { mode: "A", shares: { seller: 0, platform: 100 } };
    competingPolicy.rules[1].tiers[0] = { from: "0", until: null, fixed: "7", percent: "0", min: null, max: null };
    let next = await change("create", undefined, { policy: competingPolicy });
    let nextId = next.versions[next.versions.length - 1].id;
    await change("validate", nextId); await change("activate", nextId, { confirmation: "ACTIVER" });
    await assert.rejects(orderService.createOrder(payload, "b4f-old-policy-key-01"));
    const sellers = [];
    for (const suffix of ["a", "b"]) {
      const user = await User.create({ email: suffix + "@b4f.invalid", password: "TestPassword123", role: "vendeur" });
      await Vendeur.create({ _id: user._id, whatsappNumber: "+243820000003", paymentAmount: 0 });
      await Order.create({ phoneNumber: "+243820000003", units: 100, price: 100, currency: "USD", network: "Airtel",
        offerId: "synthetic", vendeurId: String(user._id), vendeurName: "Test", status: "COMPLETED",
        commercialSnapshot: { rate: 0, commission: 0, sellerNet: 100, currency: "USD" },
        settlementSnapshot: { saleAmount: 100, currency: "USD", rate: 1, baseCurrency: "USD",
          baseAmount: 100, baseCommission: 0, baseSellerNet: 100 } });
      sellers.push(user);
    }
    const makeRequest = async (user: any, amount: number, key: string) => {
      const q = (await withdrawalFeeQuote({ amount, currency: "USD", correspondent: "AIRTEL_COD", owner: "vendeur" })).quote!;
      return (await retraitService.createRetrait({ vendeurId: user._id, amount, currency: "USD",
        correspondent: "AIRTEL_COD", methodPayment: { type: "Momo", number: "+243820000001", intitule: "Test" } },
        withdrawalQuote(setting, "USD").quoteId, key, String(user._id), q.id)).data.retrait;
    };
    const requests = await Promise.all(sellers.map((s, i) => makeRequest(s, 10, "b4f-concurrent-000" + i)));
    const validations = await Promise.allSettled(requests.map(r => retraitService.validateRetrait(String(r._id))));
    assert.equal(validations.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(validations.filter(r => r.status === "rejected").length, 1);
    const winner = validations.findIndex(r => r.status === "fulfilled"), loser = 1 - winner;
    const won = await Retrait.findById(requests[winner]._id);
    assert.equal(await finish(won, "FAILED"), 200);
    assert.equal(await finish(won, "FAILED"), 200);
    await retraitService.validateRetrait(String(requests[loser]._id));
    const other = await Retrait.findById(requests[loser]._id);
    assert.equal(await finish(other, "FAILED"), 200);
    assert.equal(Math.round((await availableForReservation("cabunet")).available * 100), 944);

    const modeB = structuredClone(policy);
    modeB.withdrawal = { mode: "B", shares: { seller: 100, platform: 0 } };
    modeB.rules[1].tiers[0] = { from: "0", until: null, fixed: "2", percent: "0", min: null, max: null };
    next = await change("create", undefined, { policy: modeB }); nextId = next.versions[next.versions.length - 1].id;
    await change("validate", nextId); await change("activate", nextId, { confirmation: "ACTIVER" });
    expectedPayout = "8";
    const b = await makeRequest(sellers[0], 10, "b4f-mode-b-seller-001");
    await retraitService.validateRetrait(String(b._id));
    const bSaved = await Retrait.findById(b._id);
    assert.equal(bSaved?.amount, 8); assert.equal(bSaved?.financialSnapshot?.baseAmount, 10);
    assert.equal(await finish(bSaved, "COMPLETED"), 200);
    expectedPayout = "3";
    const directQuote = (await withdrawalFeeQuote({ amount: 5, currency: "USD", correspondent: "AIRTEL_COD", owner: "cabunet" })).quote!;
    const direct = await retraitService.createRetraitCabunet({ amount: 5, currency: "USD", correspondent: "AIRTEL_COD",
      methodPayment: { type: "Momo", number: "+243820000001", intitule: "Test" } }, "b4f-platform-mode-b-001", "test-admin", directQuote.id);
    const directSaved = await Retrait.findById(direct.data.retrait._id);
    assert.equal(directSaved?.amount, 3); assert.equal(directSaved?.financialSnapshot?.baseAmount, 5);
    assert.equal(await finish(directSaved, "COMPLETED"), 200);
    await change("disable", nextId, { confirmation: "DÉSACTIVER" });
    assert.equal(await paymentFeeQuote(String(offer._id), "USD", "AIRTEL_COD"), null);
    await assert.rejects(orderService.createOrder(payload, "b4f-disabled-key-001"));
    assert.equal((await Order.findById(created.order._id).lean())?.financialFeeSnapshot?.version, id);
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
