import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("S03.3-B1 financial snapshots and historical transition", { timeout: 600000 }, async t => {
  process.env.NODE_ENV = "test";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 120000 }],
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("financial_values_isolated");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  try {
    await mongoose.connect(uri);
    const { Order } = await import("../src/models/Order");
    const { Setting } = await import("../src/models/Setting");
    const Retrait = (await import("../src/models/Retrait")).default;
    const { Offre } = await import("../src/models/Offre");
    const { Vendeur } = await import("../src/models/Vendeur");
    const { orderService } = await import("../src/services/metier/orderService");
    const { applyOrderPayment } = await import("../src/services/metier/orderPaymentLifecycle");
    const { WalletService } = await import("../src/services/metier/walletService");
    const { CurrencyService } = await import("../src/services/metier/currencyService");
    const { commercialValues, settlementValues } = await import("../src/services/metier/orderFinancialValues");
    const { simulateFinancialOpening, approveFinancialOpening } = await import("../src/services/metier/financialOpeningService");
    const { FinancialOpening } = await import("../src/models/FinancialOpening");
    const { cabupayPaymentService } = await import("../src/services/providers/cabupayPaymentService");
    const { OrderNotificationService } = await import("../src/services/metier/orderNotificationService");
    t.mock.method(cabupayPaymentService, "createDeposit", async () => ({ success: true, data: { depositId: "test" } }) as any);
    t.mock.method(OrderNotificationService, "sendWhatsAppNotification", async () => true);
    const sellerId = new mongoose.Types.ObjectId();
    await Vendeur.create({ _id: sellerId, whatsappNumber: "+243812345678", paymentAmount: 0 });
    const offer = await Offre.create({ vendeurId: sellerId, vendeurName: "Test", network: "Airtel",
      priceFC: 285000, priceUSD: 100, units: 100 });
    const setting = await Setting.getDefault();
    await setting.updateCommission(10);
    const payload = { phoneNumber: "+243822345678", paymentPhone: "+243822345678", correspondent: "AIRTEL_COD",
      offerId: String(offer._id), vendeurId: String(sellerId), price: 285000, currency: "CDF", units: 100, network: "Airtel" };
    const first = (await orderService.createOrder(payload)).order!;
    await Setting.updateOne({ _id: setting._id }, { $set: { commissionRate: 20 } });
    const second = (await orderService.createOrder(payload)).order!;
    assert.equal(first.commercialSnapshot?.commission, 28500);
    assert.equal(second.commercialSnapshot?.commission, 57000);
    await Offre.updateOne({ _id: offer._id }, { $set: { priceFC: 300000, units: 200 } });
    await Vendeur.updateOne({ _id: sellerId }, { $set: { availability: "fermé" } });
    await Offre.deleteOne({ _id: offer._id });
    const paid = await applyOrderPayment(String(first._id), "COMPLETED");
    assert.ok(paid.paymentConfirmedAt instanceof Date);
    assert.equal(paid.price, 285000);
    assert.equal(paid.units, 100);
    assert.equal(paid.settlementSnapshot?.baseAmount, 100);
    assert.equal(paid.settlementSnapshot?.baseCommission, 10);
    assert.equal(paid.settlementSnapshot?.baseSellerNet, 90);
    await Setting.updateOne({ _id: setting._id }, { $set: { "exchangeRates.$[r].rate": 3000 } },
      { arrayFilters: [{ "r.currency": "CDF" }] });
    const repeated = await applyOrderPayment(String(first._id), "COMPLETED");
    assert.equal(repeated.paymentConfirmedAt?.getTime(), paid.paymentConfirmedAt?.getTime());
    await orderService.deliverOrder(String(first._id), { role: "admin", userId: "test" });
    const wallet = new WalletService();
    assert.equal((await wallet.getWalletDisponible(String(sellerId))).totalInBase.net, 90);
    assert.equal((await wallet.getWalletDisponible(String(sellerId))).ordersCount, 1);
    await assert.rejects(new CurrencyService().updateBaseCurrency("CDF"), /verrouillée/);
    await new CurrencyService().updateDefaultDisplayCurrency("USD");
    assert.equal((await wallet.getWalletDisponible(String(sellerId))).totalInDisplay.currency, "USD");
    const current = await Setting.getDefault();
    const cents = commercialValues(10.01, "USD", 33.33);
    const settlement = settlementValues(10.01, "USD", cents, current);
    assert.equal(Math.round((settlement.baseCommission + settlement.baseSellerNet) * 100), 1001);
    await Order.create({ ...payload, vendeurId: String(sellerId), vendeurName: "Test", price: 100,
      currency: "USD", status: "COMPLETED" });
    await Retrait.create({ vendeurId: sellerId, type: "vendeur", amount: 20, currency: "USD",
      status: "PENDING", payoutInitiationState: "unknown", methodPayment: { type: "Momo", number: "test", intitule: "test" } });
    const before = await simulateFinancialOpening();
    assert.equal(before.balances["vendeur:" + sellerId].uncertain, 20);
    assert.equal(await FinancialOpening.countDocuments(), 0);
    const available = (await wallet.getWalletDisponible(String(sellerId))).totalInBase.wallet;
    assert.equal((await approveFinancialOpening(before.hash, "finance-test")).count, 1);
    assert.equal((await wallet.getWalletDisponible(String(sellerId))).totalInBase.wallet, available);
    assert.equal((await approveFinancialOpening(before.hash, "finance-test")).alreadyApproved, true);
    assert.equal(await FinancialOpening.countDocuments(), 1);
    assert.equal((await wallet.getWalletDisponible(String(sellerId))).totalInBase.reservedRetraits, 20);
    await assert.rejects(orderService.updateOrder(String(first._id), { price: 1 }), /immuables/);
  } finally {
    await mongoose.disconnect();
    await repl.stop();
  }
});
