import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("S07 données financières par devise et S10 contrôle concurrent sans double prise", { timeout: 120000 }, async () => {
  const repl = await MongoMemoryReplSet.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY, version: "7.0.24" },
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  try {
    await mongoose.connect(repl.getUri("dashboard_isolated"));
    const { Order } = await import("../src/models/Order");
    const { RefundOperation } = await import("../src/models/RefundOperation");
    const { dashboardFinancialStats } = await import("../src/services/metier/dashboardFinancialStats");
    const { claimDueSeriesRefund } = await import("../src/services/metier/refundSeriesService");
    await Order.collection.insertMany([
      { status: "COMPLETED", currency: "FCFA", price: 100, commercialSnapshot: { commission: 10, currency: "XOF" },
        financialFeeSnapshot: { currency: "FCFA", estimatedFee: "3", parts: { platform: "1" } } },
      { status: "DELIVERED", currency: "XOF", price: 200, commercialSnapshot: { commission: 20, currency: "XOF" } },
      { status: "COMPLETED", currency: "USD", price: 12.5 },
      { status: "REFUNDED", currency: "USD", price: 999 },
      { status: "PENDING", currency: "USD", price: 999 },
    ]);
    const summary = await dashboardFinancialStats();
    const xof = summary.currencies.find(x => x.currency === "XOF")!;
    const usd = summary.currencies.find(x => x.currency === "USD")!;
    assert.equal(Number(xof.sales), 300); assert.equal(Number(xof.commission), 30);
    assert.equal(xof.feeCount, 1); assert.equal(Number(xof.estimatedFees), 3);
    assert.equal(Number(xof.estimatedPlatformFees), 1); assert.equal(usd.commission, null);
    assert.equal(Number(usd.sales), 12.5); assert.equal(summary.wallet, null);
    await Order.collection.insertMany(Array.from({ length: 3000 }, (_, i) => ({
      vendeurId: i % 100 === 0 ? "target" : "seller-" + i, status: "COMPLETED", price: 1, currency: "USD"
    })));
    await Order.collection.createIndex({ vendeurId: 1, status: 1 });
    const filter = { vendeurId: "target", status: "COMPLETED" };
    const before = await Order.collection.find(filter).hint({ $natural: 1 }).explain("executionStats");
    const after = await Order.collection.find(filter).explain("executionStats");
    assert.equal(after.executionStats.nReturned, before.executionStats.nReturned);
    assert.ok(after.executionStats.totalDocsExamined < before.executionStats.totalDocsExamined);
    console.log(JSON.stringify({ benchmark: "seller-order-lookup", beforeDocs: before.executionStats.totalDocsExamined,
      afterDocs: after.executionStats.totalDocsExamined, returned: after.executionStats.nReturned }));
    await RefundOperation.init();
    const due = new Date(Date.now() - 1000);
    const op = await RefundOperation.create({ dossierId: "d", orderId: "o", depositId: "p", sellerId: "s",
      amount: "10", currency: "USD", allocation: {}, policyId: "p", state: "UNKNOWN", active: true,
      approvedBy: "admin", nextCheckAt: due });
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimDueSeriesRefund()));
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(String(claims.find(Boolean)!._id), String(op._id));
    assert.ok(await claimDueSeriesRefund(new Date(Date.now() + 61000)));
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
