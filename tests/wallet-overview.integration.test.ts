import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { WalletService, IWalletInfo } from "../src/services/metier/walletService";

test("pages de vendeurs et solde affiché conservent les calculs existants", { timeout: 120000 }, async () => {
  const mongo = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1", launchTimeout: 60000 } });
  const previous = process.env.HISTORICAL_FINANCE_ENABLED;
  process.env.HISTORICAL_FINANCE_ENABLED = "false";
  try {
    await mongoose.connect(mongo.getUri("wallet_overview_test"));
    const sellers = Array.from({ length: 7 }, () => new mongoose.Types.ObjectId());
    await mongoose.connection.collection("users").insertMany(sellers.map((_id, index) => ({
      _id, role: "vendeur", email: `seller-${index}@wallet-test.invalid`,
    })));
    await mongoose.connection.collection("orders").insertMany([
      { vendeurId: String(sellers[0]), status: "DELIVERED", currency: "USD", price: 100,
        commercialSnapshot: { commission: 5, sellerNet: 95, currency: "USD" } },
      { vendeurId: String(sellers[1]), status: "COMPLETED", currency: "CDF", price: 28500 },
      { vendeurId: String(sellers[1]), status: "PENDING", currency: "USD", price: 1000 },
    ]);
    const service = new WalletService();
    const full = await service.getCabunetWallet();
    const displayed = await service.getCabunetWallet(undefined, undefined, undefined, true);
    assert.deepEqual(displayed, full);

    let concurrent = 0, peak = 0;
    service.getWalletDisponible = async (id: string) => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await new Promise(resolve => setTimeout(resolve, 5));
      concurrent--;
      return { vendeurId: id } as IWalletInfo;
    };
    const first = await service.getWalletsPage(1, 3);
    const second = await service.getWalletsPage(2, 3);
    const last = await service.getWalletsPage(3, 3);
    assert.equal(first.pagination.total, 7);
    assert.equal(first.pagination.hasMore, true);
    assert.equal(last.pagination.hasMore, false);
    assert.equal(new Set([...first.wallets, ...second.wallets, ...last.wallets].map(w => w.vendeurId)).size, 7);
    assert.ok(peak <= 5);
  } finally {
    if (previous === undefined) delete process.env.HISTORICAL_FINANCE_ENABLED;
    else process.env.HISTORICAL_FINANCE_ENABLED = previous;
    await mongoose.disconnect();
    await mongo.stop();
  }
});
