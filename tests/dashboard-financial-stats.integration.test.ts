import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { dashboardFinancialStats } from "../src/services/metier/dashboardFinancialStats";

test("les ventes du jour et des mois restent séparées par devise", { timeout: 120000 }, async () => {
  const mongo = await MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  try {
    await mongoose.connect(mongo.getUri("dashboard_sales_test"));
    const now = new Date();
    const previous = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000);
    await mongoose.connection.collection("orders").insertMany([
      { status: "DELIVERED", currency: "CDF", price: 125, deliveredAt: now, createdAt: now },
      { status: "COMPLETED", currency: "USD", price: 2.5, paymentConfirmedAt: now, createdAt: now },
      { status: "DELIVERED", currency: "FCFA", price: 1000, createdAt: now },
      { status: "COMPLETED", currency: "XOF", price: 500, createdAt: now },
      { status: "DELIVERED", currency: "CDF", price: 75, deliveredAt: previous, createdAt: previous },
      { status: "PENDING", currency: "CDF", price: 999, createdAt: now },
    ]);
    const result = await dashboardFinancialStats();
    const today = Object.fromEntries(result.periods.filter(p => p.todayOrders > 0).map(p => [p.currency, p]));
    assert.equal(today.CDF.todayOrders, 1);
    assert.equal(Number(today.CDF.todaySales), 125);
    assert.equal(Number(today.USD.todaySales), 2.5);
    assert.equal(today.XOF.todayOrders, 2);
    assert.equal(Number(today.XOF.todaySales), 1500);
    assert.equal(today.FCFA, undefined);
    assert.equal(result.currencies.find(p => p.currency === "CDF")?.orders, 2);
    assert.equal(result.periods.filter(p => p.currency === "CDF").length, 2);
    assert.equal(result.wallet, null);
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
});
