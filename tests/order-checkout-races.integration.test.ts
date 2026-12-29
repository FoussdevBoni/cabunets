import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import express from "express";
import jwt from "jsonwebtoken";
import { captureCabupayBody, signedCabupayHeaders, testCabupaySecret } from "./helpers/cabupayCallback";

test("checkout races and notification deduplication on an isolated database", { timeout: 600000 }, async t => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "new-checkout-regression-secret-not-production";
  process.env.INTERNAL_SHARED_SECRET = "gateway-regression-only";
  process.env.CABUPAY_WEBHOOK_SECRET = testCabupaySecret;
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }],
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("checkout_regression");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  let server: any;
  try {
    await mongoose.connect(uri);
    const axios = (await import("axios")).default;
    axios.defaults.adapter = async () => { throw Error("External network blocked"); };
    const { Order } = await import("../src/models/Order");
    const { Client } = await import("../src/models/Client");
    const { Offre } = await import("../src/models/Offre");
    const { Vendeur } = await import("../src/models/Vendeur");
    const User = (await import("../src/models/User")).default;
    const { cabupayPaymentService: payment } = await import("../src/services/providers/cabupayPaymentService");
    const { cabupayWhatsappService: whatsapp } = await import("../src/services/providers/cabupayWhatsappService");
    const { orderService } = await import("../src/services/metier/orderService");
    const { OrderNotificationService } = await import("../src/services/metier/orderNotificationService");
    const app = express(); app.use(express.json({ verify: captureCabupayBody }));
    app.use("/api/orders", (await import("../src/routes/metier/orderRoutes")).default);
    app.use("/api/payments", (await import("../src/routes/metier/paymentRoutes")).default);
    app.use("/api/offres", (await import("../src/routes/metier/offreRoutes")).default);
    app.use("/api/reclamations", (await import("../src/routes/metier/reclamationRoutes")).default);
    await Promise.all([Order.init(), User.init(), Client.init(), Offre.init(), Vendeur.init()]);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.on("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port + "/api";
    const user = await User.create({ email: "buyer@regression.invalid", password: "TestPassword123", role: "client" });
    await Client.create({ _id: user._id, whatsappNumber: "+243822345678" });
    const seller = await User.create({ email: "seller@regression.invalid", username: "Vendeur de test", password: "TestPassword123", role: "vendeur" });
    await Vendeur.create({ _id: seller._id, whatsappNumber: "+243812345678", paymentAmount: 0 });
    const offer = await Offre.create({ vendeurId: seller._id, vendeurName: "Vendeur de test", network: "Airtel",
      priceFC: 100, priceUSD: 1, units: 100 });
    const token = jwt.sign({ id: String(user._id), role: "client" }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    const sellerToken = jwt.sign({ id: String(seller._id), role: "vendeur" }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    const oldToken = jwt.sign({ id: String(user._id), role: "client" }, "old-key-no-longer-valid", { expiresIn: "1h" });
    let gatewayCalls = 0, outgoing = 0;
    let initialize: (dto: any) => Promise<any> = async () => ({ success: true, data: { depositId: "fake-deposit", status: "PENDING" } });
    let notify: () => Promise<boolean> = async () => true;
    t.mock.method(payment, "createDeposit", async dto => { gatewayCalls++; return initialize(dto); });
    const depositLookup = t.mock.method(payment, "getDeposit", async () => ({ data: { data: { status: "COMPLETED" } } }) as any);
    t.mock.method(whatsapp, "notifyNewOrder", async () => { outgoing++; return notify(); });
    const payload = { phoneNumber: "+243822345678", paymentPhone: "+243822345678", units: 100, price: 100,
      currency: "CDF", network: "Airtel", offerId: String(offer._id), vendeurId: String(seller._id),
      vendeurName: "Fictif", vendeurPhone: "+243812345678", correspondent: "AIRTEL_COD" };
    async function request(path: string, body: any, headers: any = {}) {
      const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    }
    const checkout = (key: string, auth?: string, fields: any = {}) => request("/orders",
      { ...payload, ...fields }, { "Idempotency-Key": key, ...(auth ? { Authorization: "Bearer " + auth } : {}) });
    const callback = (id: string, status = "COMPLETED", amount = "100") => {
      const body = { clientReference: id, depositId: "fake-deposit", status, amount, currency: "CDF" };
      return request("/payments/cabupay-callback", body, signedCabupayHeaders("/api/payments/cabupay-callback", body));
    };
    const track = (id: string, key?: string) => fetch(base + "/orders/sync-status/" + id,
      { headers: key ? { "X-Order-Tracking-Key": key } : {} });
    const api = async (path: string, method: string, auth: string, body?: unknown) => {
      const response = await fetch(base + path, { method, headers: {
        Authorization: "Bearer " + auth, "Content-Type": "application/json",
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };

    await t.test("business journey preserves the offer snapshot through delivery and complaint", async () => {
      const createdOffer = await api("/offres", "POST", sellerToken,
        { network: "Orange", priceFC: 200, priceUSD: 2, units: 200 });
      assert.equal(createdOffer.status, 201);
      const id = createdOffer.body.offre._id;
      const key = "regression-business-journey-001";
      const placed = await checkout(key, token, { offerId: id, network: "Orange", units: 200, price: 200 });
      assert.equal(placed.status, 201);
      const orderId = placed.body.order._id;
      assert.equal((await api("/orders/deliver-order/" + orderId, "GET", sellerToken)).status, 400);
      assert.equal((await api("/offres/" + id, "PUT", sellerToken, { priceFC: 300, expectedVersion: 0 })).status, 200);
      const confirmed = await callback(orderId, "COMPLETED", "200");
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal((await api("/orders/deliver-order/" + orderId, "GET", token)).status, 403);
      assert.equal((await api("/orders/deliver-order/" + orderId, "GET", sellerToken)).status, 200);
      const complaint = await api("/reclamations", "POST", token, { objet: "Livraison à vérifier",
        description: "Scénario fictif", linkedEntities: [{ type: "order", id: orderId }], attachements: [] });
      assert.equal(complaint.status, 201);
      const saved = (await Order.findById(orderId))!;
      assert.equal(saved.price, 200);
      assert.equal(saved.units, 200);
      assert.equal(saved.status, "DELIVERED");
      assert.equal((await api("/offres/" + id, "DELETE", sellerToken)).status, 200);
      assert.equal((await Order.findById(orderId))!.offerId, id);
      assert.equal((await checkout("regression-deleted-offer-001", token,
        { offerId: id, network: "Orange", units: 200, price: 300 })).status, 400);
    });

    await t.test("old sessions get 401 before any payment; guest and authenticated checkout remain separate", async () => {
      const before = gatewayCalls;
      const denied = await checkout("regression-old-session-001", oldToken);
      assert.equal(denied.status, 401);
      assert.match(denied.body.message, /Session invalide/);
      assert.equal(gatewayCalls, before);
      const guest = await checkout("regression-guest-session-001", undefined, { clientId: String(user._id) });
      assert.equal(guest.status, 201); assert.ok(!guest.body.order.clientId);
      const buyer = await checkout("regression-valid-session-001", token, { clientId: "forged" });
      assert.equal(buyer.body.order.clientId, String(user._id));
      assert.equal((await checkout("regression-valid-session-001")).status, 409);
      assert.equal((await checkout("regression-guest-session-001", token)).status, 409);
    });
    await t.test("simultaneous and later retries share one order and one payment initiation", async () => {
      const before = gatewayCalls;
      const results = await Promise.all(Array.from({ length: 8 }, () => checkout("regression-simultaneous-001", token)));
      assert.ok(results.every(result => result.status === 201));
      assert.equal(new Set(results.map(result => result.body.order._id)).size, 1);
      assert.equal(gatewayCalls - before, 1);
      assert.equal((await checkout("regression-simultaneous-001", token)).body.order._id, results[0].body.order._id);
      const conflict = await checkout("regression-simultaneous-001", token, { price: 999 });
      assert.equal(conflict.status, 409); assert.equal(gatewayCalls - before, 1);
    });
    await t.test("public tracking requires its checkout key and returns a reduced order shape", async () => {
      const key = "regression-order-tracking-key-001";
      const created = await checkout(key, token);
      assert.equal(created.status, 201);
      const manualProcessing = await fetch(base + "/orders/trait-order/" + created.body.order._id,
        { headers: { Authorization: "Bearer " + token } });
      assert.equal(manualProcessing.status, 403);
      const denied = await track(created.body.order._id);
      assert.equal(denied.status, 401);
      const allowed = await track(created.body.order._id, key);
      assert.equal(allowed.status, 200);
      const body = await allowed.json() as any;
      assert.equal(body.order._id, created.body.order._id);
      assert.ok(!("payment" in body));
      assert.ok(!("checkoutKey" in body.order));
    });
    await t.test("checkout rejects a client supplied price that differs from the offer", async () => {
      const before = gatewayCalls;
      const result = await checkout("regression-client-price-tamper-001", token, { price: 999 });
      assert.equal(result.status, 400);
      assert.match(result.body.error, /offre a changé/i);
      assert.equal(gatewayCalls, before);
    });
    await t.test("payment lookup validates amounts even when provider status uses lowercase", async () => {
      const key = "regression-lowercase-payment-001";
      const created = await checkout(key, token);
      const id = created.body.order._id;
      depositLookup.mock.mockImplementation(async () => ({
        data: { status: "FOUND", data: { depositId: "fake-deposit", status: "completed", amount: "999", currency: "CDF" } }
      }) as any);
      try {
        for (const result of [await orderService.syncOrderStatus(id, key), await orderService.traitOrder(id)]) {
          assert.equal(result.depositPaymentStatus, "UNVERIFIED");
          assert.equal(result.order.status, "PENDING");
        }
        assert.equal((await Order.findById(id))!.status, "PENDING");
      } finally {
        depositLookup.mock.mockImplementation(async () => ({ data: { data: { status: "COMPLETED" } } }) as any);
      }
    });
    await t.test("pending payments cannot be cancelled and refunded orders cannot be delivered", async () => {
      const created = await checkout("regression-cancel-pending-001", token);
      const id = created.body.order._id;
      await assert.rejects(orderService.deleteOrder(id), (e: any) => e.statusCode === 409);
      assert.equal((await Order.findById(id))!.status, "PENDING");
      await callback(id);
      await Order.updateOne({ _id: id }, { $set: { refundFinancialStatus: "FULL" } });
      await assert.rejects(orderService.deliverOrder(id, { role: "vendeur", userId: seller.id }),
        (e: any) => e.statusCode === 409);
      assert.equal((await Order.findById(id))!.status, "COMPLETED");
    });
    await t.test("concurrent delivery is idempotent and cannot cross seller boundaries", async () => {
      const created = await checkout("regression-delivery-race-001", token);
      const id = created.body.order._id;
      await callback(id);
      await assert.rejects(orderService.deliverOrder(id, { role: "vendeur", userId: String(user._id) }),
        (e: any) => e.statusCode === 403);
      const results = await Promise.all(Array.from({ length: 2 }, () =>
        orderService.deliverOrder(id, { role: "vendeur", userId: seller.id })));
      assert.ok(results.every(r => r.status === "DELIVERED"));
      const saved = (await Order.findById(id))!;
      assert.equal(saved.status, "DELIVERED");
      assert.ok(saved.deliveredAt);
    });
    await t.test("a callback arriving before initiation returns cannot fail or overwrite a paid order", async () => {
      initialize = async dto => {
        assert.equal((await callback(dto.clientReference)).status, 200);
        return { success: true, data: { depositId: "fake-deposit", status: "PENDING" } };
      };
      const result = await checkout("regression-fast-callback-001", token);
      assert.equal(result.status, 201); assert.equal(result.body.order.status, "COMPLETED");
      assert.equal((await Order.findById(result.body.order._id))!.whatsappSent, true);
      initialize = async () => ({ success: true, data: { depositId: "fake-deposit", status: "PENDING" } });
    });
    await t.test("an uncertain initiation returns a tracking reference and is never initiated again on retry", async () => {
      const before = gatewayCalls;
      initialize = async () => { throw Error("Simulated timeout after request transmission"); };
      const result = await checkout("regression-lost-response-001", token);
      assert.equal(result.status, 201); assert.ok(result.body.order._id);
      assert.equal(result.body.order.paymentInitiationState, "unknown");
      const repeated = await checkout("regression-lost-response-001", token);
      assert.equal(repeated.body.order._id, result.body.order._id);
      assert.equal(gatewayCalls - before, 1);
      assert.equal((await callback(result.body.order._id)).status, 200);
      initialize = async () => ({ success: true, data: { depositId: "fake-deposit", status: "PENDING" } });
    });
    await t.test("concurrent webhook, polling and manual processing send exactly one WhatsApp", async () => {
      const created = await checkout("regression-notification-race-001", token);
      const id = created.body.order._id, before = outgoing;
      notify = async () => { await new Promise(resolve => setTimeout(resolve, 30)); return true; };
      await Promise.all([
        ...Array.from({ length: 6 }, () => callback(id)),
        ...Array.from({ length: 4 }, () => orderService.syncOrderStatus(id, "regression-notification-race-001")),
        ...Array.from({ length: 3 }, () => orderService.traitOrder(id)),
      ]);
      assert.equal(outgoing - before, 1);
      const stored = (await Order.findById(id))!;
      assert.equal(stored.whatsappSent, true); assert.equal(stored.status, "COMPLETED");
      await callback(id); assert.equal(outgoing - before, 1);
      notify = async () => true;
    });
    await t.test("a definite WhatsApp rejection is not recorded as sent and can be retried", async () => {
      const created = await checkout("regression-wa-rejected-001", token), id = created.body.order._id;
      notify = async () => false;
      await callback(id);
      let stored = (await Order.findById(id))!;
      assert.equal(stored.whatsappSent, false); assert.equal(stored.whatsappProcessing, false);
      notify = async () => true;
      await OrderNotificationService.sendWhatsAppNotification(stored, "manuel");
      stored = (await Order.findById(id))!;
      assert.equal(stored.whatsappSent, true);
    });
    await t.test("an ambiguous WhatsApp timeout stays blocked for review, preventing blind duplicate sends", async () => {
      const created = await checkout("regression-wa-unknown-001", token), id = created.body.order._id, before = outgoing;
      notify = async () => { throw Error("Simulated delivery outcome unknown"); };
      await callback(id);
      await Promise.all([callback(id), callback(id), OrderNotificationService.sendAllPendingWhatsAppMessages()]);
      const stored = (await Order.findById(id))!;
      assert.equal(outgoing - before, 1);
      assert.equal(stored.whatsappSent, false); assert.equal(stored.whatsappProcessing, true);
      assert.ok(stored.whatsappProcessingStuckAt);
      notify = async () => true;
    });
    await t.test("failure to save a successful send never releases the send claim", async child => {
      const created = await checkout("regression-wa-save-failure-001", token), id = created.body.order._id, before = outgoing;
      const original = Order.updateOne.bind(Order);
      child.mock.method(Order, "updateOne", ((filter: any, update: any, ...rest: any[]) => {
        if (String(filter._id) === id && update.$set?.whatsappSent === true) throw Error("Simulated database outage after sending");
        return (original as any)(filter, update, ...rest);
      }) as any);
      await callback(id); await callback(id);
      assert.equal(outgoing - before, 1);
      assert.equal((await Order.findById(id))!.whatsappProcessing, true);
    });
    await t.test("late callbacks cannot regress delivered, cancelled or refunded orders", async () => {
      for (const status of ["DELIVERED", "CANCELLED", "REFUNDED"] as const) {
        const created = await checkout("regression-terminal-" + status, token);
        await Order.updateOne({ _id: created.body.order._id }, { $set: { status } });
        await callback(created.body.order._id, "FAILED");
        assert.equal((await Order.findById(created.body.order._id))!.status, status);
      }
    });
    await t.test("an uncertain initiation recovers its original reference without another payment", async child => {
      initialize = async () => { throw Error("simulated lost response"); };
      const key = "regression-recovery-reference-001", before = gatewayCalls;
      const created = await checkout(key, token);
      const id = created.body.order._id, depositId = "59df93b6-954c-4e15-bd58-5a1a7b861b31";
      assert.equal(created.body.order.paymentInitiationState, "unknown");
      child.mock.method(payment, "getTransactionStatus", async reference => ({
        success: true, data: { clientReference: reference, depositId, amount: "100", currency: "CDF" }
      }));
      depositLookup.mock.mockImplementation(async () => ({
        data: { status: "FOUND", data: { depositId, status: "COMPLETED", amount: "100", currency: "CDF" } }
      }) as any);
      try {
        await orderService.syncOrderStatus(id, key);
        const saved = await Order.findById(id);
        assert.equal(saved?.depositId, depositId); assert.equal(saved?.status, "COMPLETED");
        assert.equal(gatewayCalls - before, 1);
      } finally {
        depositLookup.mock.restore();
        initialize = async () => ({ success: true, data: { depositId: "fake-deposit", status: "PENDING" } });
      }
    });
    await t.test("legacy checkout without a key remains compatible and creates independent orders", async () => {
      const before = gatewayCalls;
      const results = await Promise.all([1, 2].map(() => request("/orders", payload, { Authorization: "Bearer " + token })));
      assert.ok(results.every(r => r.status === 201));
      assert.notEqual(results[0].body.order._id, results[1].body.order._id);
      assert.equal((await track(results[0].body.order._id)).status, 401);
      assert.equal((await track(results[0].body.order._id, "unrelated-tracking-key-001")).status, 401);
      assert.equal(gatewayCalls - before, 2);
    });
  } finally {
    if (server) await new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(resolve); });
    await mongoose.disconnect(); await repl.stop();
  }
});
