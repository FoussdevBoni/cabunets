import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryReplSet } from "mongodb-memory-server";

test("fee drafts are admin-only, versioned and leave historical transactions unchanged", { timeout: 600000 }, async () => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "isolated-fee-drafts-test";
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  let server: any;
  try {
    const uri = repl.getUri("fees_isolated");
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
    await mongoose.connect(uri);
    const express = (await import("express")).default;
    const User = (await import("../src/models/User")).default;
    const { Vendeur } = await import("../src/models/Vendeur");
    const { Admin } = await import("../src/models/Admin");
    const { Order } = await import("../src/models/Order");
    const Retrait = (await import("../src/models/Retrait")).default;
    const admin = await User.create({ email: "admin-fees@test.invalid", password: "TestPassword123", role: "admin" });
    const seller = await User.create({ email: "seller-fees@test.invalid", password: "TestPassword123", role: "vendeur" });
    await Admin.create({ _id: admin._id });
    await Vendeur.create({ _id: seller._id, whatsappNumber: "+243820000004", paymentAmount: 0 });
    const orderId = new mongoose.Types.ObjectId();
    const withdrawalId = new mongoose.Types.ObjectId();
    await Order.collection.insertOne({ _id: orderId, price: 10000, currency: "CDF" } as any);
    await Retrait.collection.insertOne({ _id: withdrawalId, amount: 100, currency: "USD" } as any);
    const orderBefore = await Order.collection.findOne({ _id: orderId });
    const withdrawalBefore = await Retrait.collection.findOne({ _id: withdrawalId });
    const app = express();
    app.use(express.json());
    app.use("/settings", (await import("../src/routes/metier/settingsRoutes")).default);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.on("listening", resolve));
    const request = (user?: any, body?: any) => fetch(`http://127.0.0.1:${server.address().port}/settings/transaction-fees`, {
      method: body ? "PUT" : "GET",
      headers: { "Content-Type": "application/json", ...(user ? { Authorization: "Bearer " +
        jwt.sign({ id: String(user._id), role: user.role }, process.env.JWT_SECRET!, { expiresIn: "1h" }) } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const payment = { kind: "payment", shares: { client: 50.25, seller: 19.75, platform: 30 }, expectedVersion: 0 };
    assert.equal((await request()).status, 401);
    assert.equal((await request(seller)).status, 403);
    assert.equal((await request(seller, payment)).status, 403);
    assert.equal((await request(admin, { ...payment, shares: { client: 50, seller: 20, platform: 20 } })).status, 400);
    assert.equal((await request(admin, payment)).status, 201);
    assert.equal((await request(admin, payment)).status, 409);
    const withdrawal = { kind: "withdrawal", shares: { seller: 70, platform: 30 }, expectedVersion: 1 };
    const concurrent = await Promise.all([request(admin, withdrawal), request(admin, withdrawal)]);
    assert.deepEqual(concurrent.map(r => r.status).sort(), [201, 409]);
    const data: any = await (await request(admin)).json();
    assert.equal(data.state, "draft");
    assert.equal(data.history.length, 2);
    assert.equal(data.latest.changedBy, String(admin._id));
    assert.deepEqual(data.latest.previous.payment, payment.shares);
    assert.deepEqual(data.latest.values.withdrawal, withdrawal.shares);
    assert.deepEqual(await Order.collection.findOne({ _id: orderId }), orderBefore);
    assert.deepEqual(await Retrait.collection.findOne({ _id: withdrawalId }), withdrawalBefore);
  } finally {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await mongoose.disconnect();
    await repl.stop();
  }
});
