import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("anciens retraits sans instantané, sans double paiement", { timeout: 180000 }, async t => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = mongo.getUri("legacy_withdrawal_hotfix");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  const previous = process.env.HISTORICAL_FINANCE_ENABLED;
  try {
    await mongoose.connect(uri);
    const { Setting } = await import("../src/models/Setting");
    const { Order } = await import("../src/models/Order");
    const Retrait = (await import("../src/models/Retrait")).default;
    const { WalletService } = await import("../src/services/metier/walletService");
    const { retraitService } = await import("../src/services/metier/retraitService");
    const { availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    const { applyVerifiedWithdrawal } = await import("../src/services/metier/withdrawalFinalization");
    const { checkRetrait } = await import("../src/controllers/metier/walletController");
    const { cabupayPayoutService } = await import("../src/services/providers/cabupayPayoutService");
    const setting = await Setting.getDefault();
    assert.equal(setting.baseCurrency, "USD");
    await setting.updateCommission(10);
    const seller = new mongoose.Types.ObjectId();
    const legacySeller = new mongoose.Types.ObjectId();
    const raceSeller = new mongoose.Types.ObjectId();
    await mongoose.connection.collection("users").insertMany([seller, legacySeller, raceSeller].map((_id, i) =>
      ({ _id, role: "vendeur", email: `legacy-hotfix-${i}@test.invalid` })));
    const methodPayment = { type: "Momo" as const, number: "test", intitule: "Test" };
    for (const id of [seller, legacySeller, raceSeller]) {
      await Order.collection.insertOne({ vendeurId: String(id), status: "COMPLETED", price: 100, currency: "USD",
        commercialSnapshot: { commission: 10, sellerNet: 90 },
        settlementSnapshot: { baseCurrency: "USD", baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } } as any);
    }
    await Retrait.collection.insertMany([
      { type: "vendeur", vendeurId: seller, amount: 20, currency: "USD", status: "COMPLETED", methodPayment },
      { type: "vendeur", vendeurId: seller, amount: 10, currency: "USD", status: "ACCEPTED", payoutId: randomUUID(), methodPayment },
      { type: "vendeur", vendeurId: legacySeller, amount: 40, currency: "USD", status: "PENDING", methodPayment },
      { type: "cabunet", amount: 5, currency: "USD", status: "COMPLETED", methodPayment },
    ] as any);
    const wallet = new WalletService();
    for (const enabled of ["false", "true"]) {
      process.env.HISTORICAL_FINANCE_ENABLED = enabled;
      const info = await wallet.getWalletDisponible(String(seller));
      assert.equal(info.totalInBase.wallet, 60);
      assert.equal(info.legacyWithdrawalReviewRequired, false);
      assert.equal(info.legacyWithdrawalsPresent, true);
      assert.equal((await availableForReservation("vendeur:" + seller)).available, 60);
      assert.equal((await availableForReservation("cabunet")).available, 25);
      let code = 200, body: any;
      const res: any = { status(n: number) { code = n; return this; }, json(v: any) { body = v; return this; } };
      await checkRetrait({ params: { vendeurId: String(seller) }, body: { amount: 0, currency: "USD" } } as any, res);
      assert.equal(code, 200);
      assert.equal(body.data.maxRetirable, 60);
    }
    let calls = 0;
    t.mock.method(cabupayPayoutService, "initiatePayout", async () => {
      calls++;
      return { success: true, data: { status: "ACCEPTED", payoutId: randomUUID() } } as any;
    });
    const create = () => retraitService.createRetrait({ vendeurId: seller, amount: 50, currency: "USD", methodPayment });
    const a = (await create()).data.retrait, b = (await create()).data.retrait;
    const results = await Promise.allSettled([a, b, a].map(w => retraitService.validateRetrait(String(w._id))));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(calls, 1);
    assert.equal((await wallet.getWalletDisponible(String(seller))).totalInBase.wallet, 10);
    const old = await Retrait.findOne({ vendeurId: legacySeller });
    assert.ok(old);
    const pending = (await retraitService.createRetrait({ vendeurId: legacySeller, amount: 60,
      currency: "USD", methodPayment })).data.retrait;
    assert.equal((await wallet.getWalletDisponible(String(legacySeller))).totalInBase.wallet, 90);
    assert.equal((await availableForReservation("vendeur:" + legacySeller)).available, 90);
    const validated = await retraitService.validateRetrait(String(old._id));
    const payout = validated.data.retrait;
    assert.equal(calls, 2);
    assert.equal(payout.financialSnapshot, undefined);
    assert.equal(await applyVerifiedWithdrawal({ clientReference: String(payout._id), payoutId: payout.payoutId!,
      amount: 41, currency: "USD", status: "COMPLETED", resolution: "provider_final" }), 409);
    await Retrait.updateOne({ _id: payout._id }, { $unset: { "reconciliation.reviewReason": "" } });
    const evidence = { clientReference: String(payout._id), payoutId: payout.payoutId!, amount: 40, currency: "USD",
      status: "COMPLETED" as const, resolution: "provider_final" as const };
    assert.equal(await applyVerifiedWithdrawal(evidence), 200);
    assert.equal(await applyVerifiedWithdrawal(evidence), 200);
    const saved = await Retrait.findById(payout._id);
    assert.equal(saved?.status, "COMPLETED");
    assert.equal(saved?.financialSnapshot, undefined);
    assert.equal((await wallet.getWalletDisponible(String(legacySeller))).totalInBase.wallet, 50);
    await assert.rejects(retraitService.validateRetrait(String(pending._id)), /Solde insuffisant/);
    assert.equal(calls, 2);
    const raceOld = await Retrait.collection.insertOne({ type: "vendeur", vendeurId: raceSeller, amount: 60,
      currency: "USD", status: "PENDING", methodPayment } as any);
    const raceNew = (await retraitService.createRetrait({ vendeurId: raceSeller, amount: 60,
      currency: "USD", methodPayment })).data.retrait;
    assert.equal((await wallet.getWalletDisponible(String(raceSeller))).totalInBase.wallet, 90);
    const race = await Promise.allSettled([raceOld.insertedId, raceNew._id, raceOld.insertedId]
      .map(id => retraitService.validateRetrait(String(id))));
    assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(calls, 3);
    assert.equal((await wallet.getWalletDisponible(String(raceSeller))).totalInBase.wallet, 30);
    const dated = await Retrait.collection.insertOne({ type: "vendeur", vendeurId: raceSeller, amount: 5,
      currency: "USD", status: "PENDING", payoutInitiationAt: new Date(), methodPayment } as any);
    assert.equal((await wallet.getWalletDisponible(String(raceSeller))).totalInBase.wallet, 25);
    assert.equal((await availableForReservation("vendeur:" + raceSeller)).available, 25);
    await assert.rejects(retraitService.validateRetrait(String(dated.insertedId)), /déjà en cours/);
    assert.equal(calls, 3);
    // Les ventes historiques restent comptées, même si leur examen est activé.
    await Order.collection.insertOne({ vendeurId: String(legacySeller), status: "DELIVERED", price: 100, currency: "USD" } as any);
    let platformAvailable: number | undefined;
    for (const flag of ["false", "true"]) {
      process.env.HISTORICAL_FINANCE_ENABLED = flag;
      const info = await wallet.getWalletDisponible(String(legacySeller));
      assert.equal(info.totalInBase.wallet, 140);
      assert.equal(info.historical?.blocked, false);
      assert.equal((await availableForReservation("vendeur:" + legacySeller)).available, 140);
      const platform = await wallet.getCabunetWallet();
      assert.equal(platform.historical.blocked, false);
      if (platformAvailable === undefined) platformAvailable = platform.disponible;
      else assert.equal(platform.disponible, platformAvailable);
    }
    const decisions = mongoose.connection.collection("historicaldecisions");
    const identifiers = () => ({ requestId: randomUUID(), requestHash: randomUUID(), claimKey: randomUUID(), snapshotHash: randomUUID() });
    const hold = await decisions.insertOne({ ...identifiers(), owner: "vendeur:" + legacySeller, kind: "hold", sourceId: "test-order",
      currency: "USD", delta: 0 } as any);
    for (const flag of ["false", "true"]) {
      process.env.HISTORICAL_FINANCE_ENABLED = flag;
      assert.equal((await wallet.getWalletDisponible(String(legacySeller))).totalInBase.wallet, 0);
      await assert.rejects(availableForReservation("vendeur:" + legacySeller), /suspendu/);
      assert.equal((await wallet.getWalletDisponible(String(raceSeller))).totalInBase.wallet, 25);
    }
    await decisions.insertOne({ ...identifiers(), owner: "vendeur:" + legacySeller, kind: "resolve", sourceId: String(hold.insertedId),
      currency: "USD", delta: 0 } as any);
    assert.equal((await wallet.getWalletDisponible(String(legacySeller))).totalInBase.wallet, 140);
  } finally {
    if (previous === undefined) delete process.env.HISTORICAL_FINANCE_ENABLED;
    else process.env.HISTORICAL_FINANCE_ENABLED = previous;
    await mongoose.disconnect();
    await mongo.stop();
  }
});
