import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

test("les reprises et demandes concurrentes réutilisent la demande vendeur", { timeout: 120000 }, async t => {
  const mongo = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1", launchTimeout: 60000 } });
  try {
    await mongoose.connect(mongo.getUri("seller_retry_test"));
    const { retraitService } = await import("../src/services/metier/retraitService");
    const { WalletService } = await import("../src/services/metier/walletService");
    const { Setting } = await import("../src/models/Setting");
    const { default: Retrait } = await import("../src/models/Retrait");
    const { withdrawalQuote } = await import("../src/services/metier/withdrawalAccounting");
    t.mock.method(WalletService.prototype, "getWalletDisponible", async () => ({ totalInBase: { wallet: 1000 } }) as never);
    const quote = withdrawalQuote(await Setting.getDefault(), "USD");
    const input = { vendeurId: new mongoose.Types.ObjectId(), type: "vendeur" as const, amount: 10,
      currency: "USD" as const, correspondent: "AIRTEL_COD",
      methodPayment: { type: "Momo" as const, number: "243812345678", intitule: "Test" } };
    const key = "test-seller-request-123456";
    const results = await Promise.all(Array.from({ length: 4 }, () => retraitService.createRetrait(input, quote.quoteId, key)));
    assert.equal(new Set(results.map(r => String(r.data.retrait._id))).size, 1);
    const retry = await retraitService.createRetrait(input, "ancienne-cotation", key);
    assert.equal(String(retry.data.retrait._id), String(results[0].data.retrait._id));
    await assert.rejects(retraitService.createRetrait({ ...input, amount: 11 }, quote.quoteId, key), /autre retrait/);
    await assert.rejects(retraitService.createRetrait({ ...input, vendeurId: new mongoose.Types.ObjectId() }, quote.quoteId, key), /autre retrait/);
    assert.equal(await Retrait.countDocuments(), 1);
    await retraitService.createRetrait(input, quote.quoteId, "test-actor-request-123456", "admin-a");
    await assert.rejects(retraitService.createRetrait(input, quote.quoteId, "test-actor-request-123456", "admin-b"), /autre retrait/);
    const legacy = await Promise.all([1, 2].map(() => retraitService.createRetrait(input, quote.quoteId)));
    assert.notEqual(String(legacy[0].data.retrait._id), String(legacy[1].data.retrait._id));
    const serialized = JSON.parse(JSON.stringify(results[0].data.retrait));
    assert.equal(serialized.requestKeyHash, undefined);
    assert.equal(serialized.requestFingerprint, undefined);
  } finally { await mongoose.disconnect(); await mongo.stop(); }
});
