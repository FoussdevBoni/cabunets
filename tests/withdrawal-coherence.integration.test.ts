import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("B2 reservations and exchange snapshots on isolated MongoDB", { timeout: 180000 }, async t => {
  process.env.NODE_ENV = "test";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("withdrawal_b2");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  try {
    await mongoose.connect(uri);
    const { Setting } = await import("../src/models/Setting");
    const { Order } = await import("../src/models/Order");
    const Retrait = (await import("../src/models/Retrait")).default;
    const User = (await import("../src/models/User")).default;
    const { retraitService } = await import("../src/services/metier/retraitService");
    const { WalletService } = await import("../src/services/metier/walletService");
    const { withdrawalQuote, withdrawalValues } = await import("../src/services/metier/withdrawalAccounting");
    const { withWithdrawalReservation } = await import("../src/services/metier/withdrawalReservation");
    const { cabupayPayoutService } = await import("../src/services/providers/cabupayPayoutService");
    const setting = await Setting.getDefault();
    await setting.updateCommission(50);
    const seller = await User.create({ email: "seller-b2@test.invalid", password: "TestPassword123", role: "vendeur" });
    const other = await User.create({ email: "other-b2@test.invalid", password: "TestPassword123", role: "vendeur" });
    for (const id of [seller._id, other._id]) await Order.create({
      phoneNumber: "test", units: 1, price: 200, currency: "USD", network: "Airtel",
      offerId: "test", vendeurId: String(id), vendeurName: "Test", status: "COMPLETED"
    });
    let calls = 0;
    let outcome = "ACCEPTED";
    t.mock.method(cabupayPayoutService, "initiatePayout", async (dto: any) => {
      calls++;
      if (outcome === "timeout") throw Error("simulated timeout");
      return { success: true, data: { status: outcome, payoutId: "test-" + dto.clientReference,
        resolution: outcome === "FAILED" ? "provider_final" : undefined } } as any;
    });
    const methodPayment = { type: "Momo" as const, number: "test", intitule: "Test" };
    const create = (id: unknown, amount: number, currency = "USD") =>
      retraitService.createRetrait({ vendeurId: id as any, amount, currency: currency as any, methodPayment });
    const a = (await create(seller._id, 80)).data.retrait;
    const b = (await create(seller._id, 80)).data.retrait;
    const c = (await create(other._id, 80)).data.retrait;
    const results = await Promise.allSettled([a, b, a, c].map(w => retraitService.validateRetrait(String(w._id))));
    assert.equal(results.filter(x => x.status === "fulfilled").length, 2);
    assert.equal(calls, 2);
    assert.equal(await Retrait.countDocuments({ _id: { $in: [a._id, b._id] }, status: "PENDING", payoutInitiationState: { $exists: false } }), 1);
    const wallet = new WalletService();
    const affordable = await Promise.all([5, 5].map(n => create(other._id, n)));
    await Promise.all(affordable.map(w => retraitService.validateRetrait(String(w.data.retrait._id))));
    const settled = (await create(other._id, 2850, "CDF")).data.retrait;
    await retraitService.validateRetrait(String(settled._id));
    await Retrait.updateOne({ _id: settled._id }, { $set: { status: "COMPLETED" } });
    const quote = withdrawalQuote(setting, "CDF");
    const fx = (await create(seller._id, 28500, "CDF")).data.retrait;
    await Setting.updateOne({ _id: setting._id }, { $set: { "exchangeRates.$[r].rate": 3000 } },
      { arrayFilters: [{ "r.currency": "CDF" }] });
    const fresh = await Setting.getDefault();
    assert.equal((await wallet.getWalletDisponible(String(other._id))).totalInBase.wallet, 9);
    assert.throws(() => withdrawalValues(fresh, 28500, "CDF", quote.quoteId), /taux de change a changé/);
    await assert.rejects(retraitService.createRetrait({ vendeurId: other._id, amount: 1,
      currency: "CDF", methodPayment }, quote.quoteId), /taux de change a changé/);
    assert.equal((await Retrait.findById(fx._id))?.financialSnapshot?.baseAmount, 10);
    outcome = "FAILED";
    await retraitService.validateRetrait(String(fx._id));
    assert.equal((await wallet.getWalletDisponible(String(seller._id))).totalInBase.wallet, 20);
    const uncertain = (await create(seller._id, 30000, "CDF")).data.retrait;
    outcome = "timeout";
    await assert.rejects(retraitService.validateRetrait(String(uncertain._id)));
    assert.equal((await Retrait.findById(uncertain._id))?.payoutInitiationState, "unknown");
    assert.equal((await wallet.getWalletDisponible(String(seller._id))).totalInBase.wallet, 10);
    const interrupted = (await create(seller._id, 5)).data.retrait;
    await withWithdrawalReservation("vendeur:" + seller._id, async session => {
      await Retrait.updateOne({ _id: interrupted._id }, { $set: { payoutInitiationState: "starting" } }, { session });
    }, String(interrupted._id));
    const before = calls;
    await assert.rejects(retraitService.validateRetrait(String(interrupted._id)));
    assert.equal(calls, before);
    assert.equal((await wallet.getWalletDisponible(String(seller._id))).totalInBase.wallet, 5);
    outcome = "ACCEPTED";
    const platform = await Promise.allSettled([150, 100].map(amount =>
      retraitService.createRetraitCabunet({ amount, currency: "USD", methodPayment })));
    assert.equal(platform.filter(x => x.status === "fulfilled").length, 1);
    assert.equal(calls, before + 1);
    const platformBefore = calls;
    const replays = await Promise.all([1, 2].map(() =>
      retraitService.createRetraitCabunet({ amount: 10, currency: "USD", methodPayment }, "same-platform-request-001", "admin-a")));
    assert.equal(String(replays[0].data.retrait._id), String(replays[1].data.retrait._id));
    assert.equal(calls, platformBefore + 1);
    await assert.rejects(retraitService.createRetraitCabunet({ amount: 11, currency: "USD", methodPayment },
      "same-platform-request-001", "admin-a"), /autre retrait/);
    await assert.rejects(retraitService.createRetraitCabunet({ amount: 10, currency: "USD", methodPayment },
      "same-platform-request-001", "admin-b"), /autre retrait/);
    const ambiguous = (await create(other._id, 1)).data.retrait;
    outcome = "REJECTED"; // No verified initiation_rejected resolution.
    const availableBefore = (await wallet.getWalletDisponible(String(other._id))).totalInBase.wallet;
    await assert.rejects(retraitService.validateRetrait(String(ambiguous._id)), /incertain/);
    const held = await Retrait.findById(ambiguous._id);
    assert.equal(held?.status, "PENDING");
    assert.equal(held?.payoutInitiationState, "unknown");
    assert.equal((await wallet.getWalletDisponible(String(other._id))).totalInBase.wallet, availableBefore - 1);
    const legacy = await Retrait.create({ vendeurId: other._id, type: "vendeur", amount: 1, currency: "USD",
      status: "PENDING", methodPayment });
    outcome = "ACCEPTED";
    assert.equal((await retraitService.validateRetrait(String(legacy._id))).data.retrait.status, "ACCEPTED");
    await Retrait.updateOne({ _id: legacy._id }, { $set: { status: "COMPLETED" } });
    const pending = (await create(other._id, 1)).data.retrait;
    assert.equal((await retraitService.validateRetrait(String(pending._id))).data.retrait.status, "ACCEPTED");
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
