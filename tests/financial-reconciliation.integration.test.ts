import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import express from "express";
import jwt from "jsonwebtoken";

test("S03.4 isolated snapshot, admin access, deduplication and source immutability", { timeout: 600000 }, async t => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "s034-isolated-test-secret";
  process.env.FINANCIAL_RECONCILIATION_ENABLED = "true";
  process.env.FINANCIAL_RECONCILIATION_DB_NAME = "reconciliation_isolated";
  delete process.env.FINANCIAL_RECONCILIATION_GATEWAY_READ_ENABLED;
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  let server: any;
  try {
    const uri = repl.getUri("reconciliation_isolated");
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
    await mongoose.connect(uri);
    const { Setting } = await import("../src/models/Setting");
    const User = (await import("../src/models/User")).default;
    const { Admin } = await import("../src/models/Admin");
    const { Vendeur } = await import("../src/models/Vendeur");
    const { Order } = await import("../src/models/Order");
    const Retrait = (await import("../src/models/Retrait")).default;
    const { FinancialOpening } = await import("../src/models/FinancialOpening");
    const { createReconciliation } = await import("../src/services/metier/financialReconciliationService");
    const routes = (await import("../src/routes/metier/financialReconciliationRoutes")).default;
    const setting = await Setting.getDefault();
    const seller = await User.create({ email: "seller@reconciliation.invalid", password: "TestPassword123", role: "vendeur" });
    const other = await User.create({ email: "other@reconciliation.invalid", password: "TestPassword123", role: "vendeur" });
    const admin = await User.create({ email: "admin@reconciliation.invalid", password: "TestPassword123", role: "admin" });
    await Admin.create({ _id: admin._id });
    await Vendeur.create({ _id: seller._id, whatsappNumber: "+243820000001", paymentAmount: 0 });
    await Vendeur.create({ _id: other._id, whatsappNumber: "+243820000002", paymentAmount: 0 });
    const id = new mongoose.Types.ObjectId();
    await Order.collection.insertOne({ _id: id, vendeurId: String(seller._id), price: 285000, currency: "CDF",
      status: "DELIVERED", depositPaymentStatus: "COMPLETED", depositId: "11111111-1111-4111-8111-111111111111",
      commercialSnapshot: { rate: 10, commission: 28500, sellerNet: 256500, currency: "CDF" },
      settlementSnapshot: { saleAmount: 285000, currency: "CDF", rate: 2850, baseCurrency: setting.baseCurrency, baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } });
    await Retrait.collection.insertOne({ _id: new mongoose.Types.ObjectId(), vendeurId: seller._id, type: "vendeur",
      amount: 28500, currency: "CDF", status: "PENDING", payoutInitiationState: "unknown",
      financialSnapshot: { amount: 28500, currency: "CDF", rate: 2850, baseCurrency: setting.baseCurrency, baseAmount: 10, recordedAt: new Date() } });
    const snapshot = async () => Promise.all([Order, Retrait, FinancialOpening, Setting].map(m => m.collection.find({}).sort({ _id: 1 }).toArray()));
    const before = JSON.stringify(await snapshot());
    const app = express();
    app.use(express.json());
    app.use("/reconciliation", routes);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.on("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port + "/reconciliation";
    const request = (path: string, user?: any, body?: any) => fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...(user ? { Authorization: "Bearer " + jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET!, { expiresIn: "1h" }) } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal((await request("/runs", undefined, {})).status, 401);
    assert.equal((await request("/runs", seller, {})).status, 403);
    assert.equal((await request("/runs", other, {})).status, 403);
    assert.equal((await request("/runs", admin, { compareGateway: true })).status, 403);
    const first = await request("/runs", admin, { seller: String(seller._id) });
    assert.equal(first.status, 200);
    const run: any = await first.json();
    const second: any = await (await request("/runs", admin, { seller: String(seller._id) })).json();
    assert.equal(run._id, second._id);
    const page: any = await (await request("/runs/" + run._id + "?section=sellerBalances&limit=1", admin)).json();
    assert.equal(page.total, 1);
    assert.equal(page.rows[0].available, 80);
    assert.equal(page.rows[0].operationalAvailable, 80);
    assert.equal(page.rows[0].unexplainedDifference, 0);
    assert.equal((await request("/runs/" + run._id + "/export", seller)).status, 403);
    assert.equal((await request("/runs/" + run._id + "/export", admin)).status, 200);
    assert.equal((await request("/runs/" + run._id + "?section=issues&limit=999", admin)).status, 400);
    const locks = mongoose.connection.db!.collection<any>("financial_reconciliation_locks");
    await locks.insertOne({ _id: "global", token: "test", expiresAt: new Date(Date.now() + 60000) });
    await assert.rejects(createReconciliation({}), (e: any) => e.status === 409);
    await locks.deleteOne({ _id: "global" });
    const { walletService } = await import("../src/services/metier/walletService");
    const globalRun = await createReconciliation({});
    const globalReport: any = await (await import("../src/services/metier/financialReconciliationService")).getReconciliation(globalRun!._id);
    assert.equal(globalReport.platformBalance.operationalAvailable, 10);
    assert.equal(globalReport.platformBalance.unexplainedDifference, 0);
    const originalPlatform = walletService.getCabunetWallet.bind(walletService);
    const faultyPlatform = t.mock.method(walletService, "getCabunetWallet", async (...args: Parameters<typeof originalPlatform>) => {
      const wallet = await originalPlatform(...args);
      return { ...wallet, disponible: wallet.disponible + setting.getExchangeRate(wallet.currency) };
    });
    const platformRun = await createReconciliation({});
    const platformReport: any = await (await import("../src/services/metier/financialReconciliationService")).getReconciliation(platformRun!._id);
    assert.equal(platformReport.platformBalance.unexplainedDifference, 1);
    faultyPlatform.mock.restore();
    const original = walletService.getWalletDisponible.bind(walletService);
    const injected = t.mock.method(walletService, "getWalletDisponible", async (...args: Parameters<typeof original>) => {
      const wallet = await original(...args);
      return { ...wallet, totalInBase: { ...wallet.totalInBase, wallet: wallet.totalInBase.wallet + 7 } };
    });
    const faulty = await createReconciliation({ seller: String(seller._id) });
    const faultyRun: any = await (await import("../src/services/metier/financialReconciliationService")).getReconciliation(faulty!._id);
    assert.equal(faultyRun.sellerBalances[0].unexplainedDifference, 7);
    assert.ok(faultyRun.issues.some((i: any) => i.category === "wallet_difference"));
    injected.mock.restore();
    const concurrentId = new mongoose.Types.ObjectId();
    let inserted = false;
    const concurrent = t.mock.method(walletService, "getWalletDisponible", async (...args: Parameters<typeof original>) => {
      if (!inserted) {
        inserted = true;
        await Order.collection.insertOne({ _id: concurrentId, vendeurId: String(seller._id), price: 285000, currency: "CDF",
          status: "COMPLETED", commercialSnapshot: { rate: 10, commission: 28500, sellerNet: 256500, currency: "CDF" },
          settlementSnapshot: { saleAmount: 285000, currency: "CDF", rate: 2850, baseCurrency: setting.baseCurrency, baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } });
      }
      return original(...args);
    });
    try {
      const during = await createReconciliation({ seller: String(seller._id) });
      const saved: any = await (await import("../src/services/metier/financialReconciliationService")).getReconciliation(during!._id);
      assert.equal(saved.sellerBalances[0].operationalAvailable, 80);
      assert.equal(saved.sellerBalances[0].unexplainedDifference, 0);
    } finally { concurrent.mock.restore(); await Order.collection.deleteOne({ _id: concurrentId }); }
    process.env.FINANCIAL_RECONCILIATION_DB_NAME = "unauthorized";
    await assert.rejects(createReconciliation({}), (e: any) => e.status === 503);
    assert.equal(JSON.stringify(await snapshot()), before);
  } finally {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await mongoose.disconnect();
    await repl.stop();
  }
});
