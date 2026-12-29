import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { captureCabupayBody, signedCabupayHeaders, testCabupaySecret } from "./helpers/cabupayCallback";

test("payments, wallet reservations and payout callbacks preserve financial invariants", { timeout: 600000 }, async t => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "cabunets-financial-session03-test-secret";
  process.env.INTERNAL_SHARED_SECRET = "session03-only-gateway-header";
  process.env.CABUPAY_WEBHOOK_SECRET = testCabupaySecret;
  const repl = await MongoMemoryReplSet.create({ instanceOpts: [{ launchTimeout: 60000 }], replSet: { count: 1, storageEngine: "wiredTiger" } });
  let server: any;
  try {
    await mongoose.connect(repl.getUri("cabunets_financial_session03"));
    const express = (await import("express")).default;
    const User = (await import("../src/models/User")).default;
    const { Vendeur } = await import("../src/models/Vendeur");
    const { Admin } = await import("../src/models/Admin");
    const { Setting } = await import("../src/models/Setting");
    const { Order } = await import("../src/models/Order");
    const Retrait = (await import("../src/models/Retrait")).default;
    const { deliverNextWithdrawalNotice } = await import("../src/services/metier/withdrawalNotification");
    const { CabupayInbox } = await import("../src/services/metier/cabupayInbox");
    const { WalletService } = await import("../src/services/metier/walletService");
    const { cabupayPayoutService } = await import("../src/services/providers/cabupayPayoutService");
    const { cabupayWhatsappService } = await import("../src/services/providers/cabupayWhatsappService");
    const { OrderNotificationService } = await import("../src/services/metier/orderNotificationService");

    const app = express();
    app.use(express.json({ verify: captureCabupayBody }));
    app.use("/api/retraits", (await import("../src/routes/metier/retraitRoutes")).default);
    app.use("/api/wallet", (await import("../src/routes/metier/walletRoutes")).default);
    app.use("/api/payments", (await import("../src/routes/metier/paymentRoutes")).default);
    await Promise.all([User.init(), Vendeur.init(), Admin.init(), Setting.init(), Order.init(), Retrait.init()]);

    const seller = await User.create({ email: "seller-finance@session03.invalid", password: "TestPassword123", role: "vendeur" });
    const admin = await User.create({ email: "admin-finance@session03.invalid", password: "TestPassword123", role: "admin" });
    await Promise.all([
      Vendeur.create({ _id: seller._id, whatsappNumber: "+243820003001", paymentAmount: 0 }),
      Admin.create({ _id: admin._id }),
      Setting.create({ commissionRate: 0.45, baseCurrency: "USD", defaultDisplayCurrency: "CDF",
        exchangeRates: [
          { currency: "USD", rate: 1, isActive: true },
          { currency: "CDF", rate: 2850, isActive: true },
          { currency: "FCFA", rate: 600, isActive: true },
          { currency: "XOF", rate: 600, isActive: true },
          { currency: "EUR", rate: 0.92, isActive: true },
        ], minWithdrawalAmount: 1000, maxWithdrawalAmount: 1000000 }),
      Order.create({ phoneNumber: "+243820000000", paymentPhone: "+243820000000", units: 1000,
        price: 300000, currency: "CDF", network: "Airtel", offerId: "fixture-offer", vendeurId: String(seller._id),
        vendeurName: "Finance test", vendeurPhone: "+243820003001", clientId: "", status: "COMPLETED" }),
    ]);

    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.on("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const token = jwt.sign({ id: String(admin._id), role: "admin" }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    const request = async (path: string, init: any = {}) => {
      const response = await fetch(base + path, {
        ...init,
        headers: { ...(init.headers || {}), ...(init.auth === false ? {} : { Authorization: `Bearer ${token}` }),
          ...(init.gateway ? signedCabupayHeaders("/api" + path, init.body) : {}),
          ...(init.body ? { "Content-Type": "application/json" } : {}) },
        body: init.body ? JSON.stringify(init.body) : undefined,
      });
      return { status: response.status, body: await response.json().catch(() => ({})) as any };
    };
    const withdrawal = (amount: number, currency = "USD") => Retrait.create({
      vendeurId: seller._id, vendeur: seller._id, type: "vendeur", amount, currency, status: "PENDING",
      financialSnapshot: { amount, currency, baseCurrency: "USD", rate: currency === "USD" ? 1 : 2850,
        baseAmount: Math.round(amount / (currency === "USD" ? 1 : 2850) * 100) / 100, recordedAt: new Date() },
      methodPayment: { type: "Momo", number: "+243820003001", intitule: "Vendeur test" }, correspondent: "AIRTEL_COD",
    });

    await t.test("USD requests are checked in the configured base currency before any payout", async child => {
      let providerCalls = 0;
      child.mock.method(cabupayPayoutService, "initiatePayout", async () => {
        providerCalls++;
        return { success: true, message: "accepted", data: { payoutId: "unused", status: "ACCEPTED" } } as any;
      });
      const quote = await request("/wallet/" + seller._id + "/check-retrait", { method: "POST", body: { amount: 0, currency: "USD" } });
      const tooLarge = await request("/retraits", { method: "POST", body: {
        vendeurId: String(seller._id), amount: 200, currency: "USD", correspondent: "AIRTEL_COD",
        quoteId: quote.body.data.quoteId,
        methodPayment: { type: "Momo", number: "+243820003001", intitule: "Vendeur test" },
      } });
      assert.equal(tooLarge.status, 400);
      assert.equal(await Retrait.countDocuments(), 0);
      assert.equal(providerCalls, 0);
      const wallet = await new WalletService().getWalletDisponible(String(seller._id));
      assert.equal(wallet.totalInDisplay.currency, "CDF");
      assert.ok(wallet.totalInBase.wallet > 100 && wallet.totalInBase.wallet < 105);
    });

    const first = await withdrawal(60);
    const second = await withdrawal(60);

    await t.test("concurrent payout validation reserves funds and only initiates one provider call", async child => {
      let providerCalls = 0;
      let announceStarted!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { announceStarted = resolve; });
      const blocked = new Promise<void>(resolve => { release = resolve; });
      child.mock.method(cabupayPayoutService, "initiatePayout", async dto => {
        providerCalls++;
        assert.equal(dto.clientReference, String(first._id));
        announceStarted();
        await blocked;
        return { success: true, message: "accepted", data: { payoutId: "11111111-1111-4111-8111-111111111111", status: "ACCEPTED" } } as any;
      });

      const firstValidation = request(`/retraits/${first._id}/validate`, { method: "PUT", body: {} });
      await started;
      const duplicateSameRequest = await request(`/retraits/${first._id}/validate`, { method: "PUT", body: {} });
      assert.equal(duplicateSameRequest.status, 409);
      const competingWithdrawal = await request(`/retraits/${second._id}/validate`, { method: "PUT", body: {} });
      assert.equal(competingWithdrawal.status, 400);
      release();
      const firstResult = await firstValidation;
      assert.equal(firstResult.status, 200);
      assert.equal(providerCalls, 1);
      const [savedFirst, savedSecond] = await Promise.all([Retrait.findById(first._id), Retrait.findById(second._id)]);
      assert.equal(savedFirst?.status, "ACCEPTED");
      assert.equal(savedFirst?.payoutInitiationState, "accepted");
      assert.equal(savedSecond?.status, "PENDING");
      assert.equal(savedSecond?.payoutInitiationState, undefined);
      const wallet = await new WalletService().getWalletDisponible(String(seller._id));
      assert.equal(wallet.reservedRetraits.length, 1);
      assert.equal(wallet.reservedRetraits[0].total, 60);
      assert.ok(wallet.totalInBase.wallet >= 0);
      assert.ok(wallet.totalInBase.wallet < 45);
    });

    await t.test("uncertain provider results remain reserved and cannot be retried automatically", async child => {
      const uncertain = await withdrawal(10);
      let providerCalls = 0;
      child.mock.method(cabupayPayoutService, "initiatePayout", async () => {
        providerCalls++;
        throw new Error("Simulated timeout after request transmission");
      });
      const failedRequest = await request(`/retraits/${uncertain._id}/validate`, { method: "PUT", body: {} });
      assert.equal(failedRequest.status, 500);
      let saved = await Retrait.findById(uncertain._id);
      assert.equal(saved?.status, "PENDING");
      assert.equal(saved?.payoutInitiationState, "unknown");
      const retry = await request(`/retraits/${uncertain._id}/validate`, { method: "PUT", body: {} });
      assert.equal(retry.status, 409);
      assert.equal(providerCalls, 1);
      const wallet = await new WalletService().getWalletDisponible(String(seller._id));
      assert.ok(wallet.reservedRetraits.some(item => item.total === 70));
    });

    await t.test("a payout callback can win the race against a late initiation response", async child => {
      const early = await withdrawal(5);
      let whatsappCalls = 0;
      child.mock.method(cabupayWhatsappService, "notifyAnnonce", async () => { whatsappCalls++; return true; });
      child.mock.method(cabupayPayoutService, "initiatePayout", async dto => {
        const callback = await request("/retraits/cabupay-callback", { method: "POST", gateway: true, body: {
          payoutId: "22222222-2222-4222-8222-222222222222", clientReference: dto.clientReference,
          status: "COMPLETED", amount: "5", currency: "USD", providerTransactionId: "provider-early-session03",
        } });
        assert.equal(callback.status, 200);
        return { success: true, message: "late accepted response", data: { payoutId: "22222222-2222-4222-8222-222222222222", status: "ACCEPTED" } } as any;
      });
      const result = await request(`/retraits/${early._id}/validate`, { method: "PUT", body: {} });
      assert.equal(result.status, 200);
      assert.equal(result.body.retrait.data.retrait.status, "COMPLETED");
      await deliverNextWithdrawalNotice();
      assert.equal(whatsappCalls, 1);
      const stored = await Retrait.findById(early._id);
      assert.equal(stored?.status, "COMPLETED");
      assert.equal(stored?.providerTransactionId, "provider-early-session03");
      assert.equal(stored?.soldeWalletApres, stored!.soldeWalletAvant! - stored!.amount);
    });

    await t.test("payout callbacks validate identity and amounts, then apply only one final transition", async child => {
      let whatsappCalls = 0;
      child.mock.method(cabupayWhatsappService, "notifyAnnonce", async () => { whatsappCalls++; return true; });
      const payload = { payoutId: "11111111-1111-4111-8111-111111111111", clientReference: String(first._id), status: "COMPLETED", amount: "60", currency: "USD", providerTransactionId: "provider-tx-session03" };
      assert.equal((await request("/retraits/cabupay-callback", { method: "POST", auth: false, body: payload })).status, 401);
      assert.equal((await request("/retraits/cabupay-callback", { method: "POST", gateway: true, body: { ...payload, amount: "61" } })).status, 409);
      assert.equal((await request("/retraits/cabupay-callback", { method: "POST", gateway: true, body: { ...payload, currency: "CDF" } })).status, 409);
      assert.equal((await Retrait.findById(first._id))?.status, "ACCEPTED");
      // Simulate human investigation of the deliberately contradictory fixture.
      await CabupayInbox.deleteMany({ kind: "payout", "payload.clientReference": String(first._id) });
      await Retrait.updateOne({ _id: first._id }, { $unset: { "reconciliation.reviewReason": "", "reconciliation.reviewRequired": "" } });

      const results = await Promise.all(Array.from({ length: 6 }, () => request("/retraits/cabupay-callback", { method: "POST", gateway: true, body: payload })));
      assert.ok(results.every(result => [200, 409, 503].includes(result.status)));
      const completed = await Retrait.findById(first._id);
      assert.equal(completed?.status, "COMPLETED");
      assert.equal(completed?.providerTransactionId, "provider-tx-session03");
      assert.equal(completed?.soldeWalletApres, completed!.soldeWalletAvant! - completed!.amount);
      while (await deliverNextWithdrawalNotice()) {}
      assert.equal(whatsappCalls, 1);
      assert.equal((await request("/retraits/cabupay-callback", { method: "POST", gateway: true, body: { ...payload, status: "FAILED" } })).status, 409);
      assert.equal((await Retrait.findById(first._id))?.status, "COMPLETED");

      assert.equal((await request(`/retraits/${first._id}`, { method: "PUT", body: { status: "REJECTED" } })).status, 409);
      assert.equal((await request(`/retraits/${first._id}/reject`, { method: "PUT", body: { reason: "test" } })).status, 409);
      assert.equal((await request(`/retraits/${first._id}`, { method: "DELETE" })).status, 409);
      const many = await request("/retraits/delete-many", { method: "POST", body: { ids: [String(first._id)] } });
      assert.equal(many.status, 200);
      assert.equal(many.body.deletedCount, 0);
      assert.ok(await Retrait.findById(first._id), "settled withdrawal history must remain stored");
      const wallet = await new WalletService().getWalletDisponible(String(seller._id));
      assert.equal(wallet.reservedRetraits.length, 1, "only the uncertain payout stays reserved");
      assert.ok(wallet.totalInBase.wallet >= 0);
    });

    await t.test("Cabunet commission payouts reserve available proceeds in the requested currency", async child => {
      let providerCalls = 0;
      child.mock.method(cabupayPayoutService, "initiatePayout", async dto => {
        providerCalls++;
        assert.equal(dto.currency, "CDF");
        assert.equal(dto.amount, "100");
        return { success: true, message: "accepted", data: { payoutId: "payout-cabunet-session03", status: "ACCEPTED" } } as any;
      });
      const before = await new WalletService().getCabunetWallet();
      const insufficient = await request("/retraits/retirer-commission", { method: "POST", headers: { "Idempotency-Key": "platform-insufficient-test" }, body: {
        amount: 5, currency: "USD", methodPayment: { type: "Momo", number: "+243820003001", intitule: "Cabunet" },
      } });
      assert.equal(insufficient.status, 400);
      assert.equal(providerCalls, 0);
      const accepted = await request("/retraits/retirer-commission", { method: "POST", headers: { "Idempotency-Key": "platform-accepted-test" }, body: {
        amount: 100, currency: "CDF", correspondent: "AIRTEL_COD",
        methodPayment: { type: "Momo", number: "+243820003001", intitule: "Cabunet" },
      } });
      assert.equal(accepted.status, 201);
      assert.equal(providerCalls, 1);
      const saved = await Retrait.findById(accepted.body.data.retrait._id);
      assert.equal(saved?.type, "cabunet");
      assert.equal(saved?.status, "ACCEPTED");
      assert.equal(saved?.payoutInitiationState, "accepted");
      const after = await new WalletService().getCabunetWallet();
      assert.ok(after.reservee >= 100);
      assert.ok(after.disponible < before.disponible);
    });

    await t.test("payment callbacks reject bad references and optional amount/currency mismatches", async child => {
      child.mock.method(OrderNotificationService, "sendWhatsAppNotification", async () => undefined);
      const paid = await Order.create({ phoneNumber: "+243820000000", paymentPhone: "+243820000000", units: 10,
        price: 10000, currency: "CDF", network: "Airtel", offerId: "payment-fixture", vendeurId: String(seller._id),
        vendeurName: "Finance test", vendeurPhone: "+243820003001", clientId: "", depositId: "deposit-expected",
        status: "PENDING", affiliateVersion: 0 });
      const callback = (body: any, gateway = true) => request("/payments/cabupay-callback", {
        method: "POST", auth: false, gateway, body,
      });
      const payload = { clientReference: String(paid._id), depositId: "deposit-expected", status: "COMPLETED", amount: "10000", currency: "CDF" };
      assert.equal((await callback(payload, false)).status, 401);
      assert.equal((await callback({ ...payload, depositId: "wrong-deposit" })).status, 409);
      assert.equal((await callback({ ...payload, amount: "10001" })).status, 409);
      assert.equal((await callback({ ...payload, currency: "USD" })).status, 409);
      assert.equal((await Order.findById(paid._id))?.status, "PENDING");
      assert.equal((await callback(payload)).status, 200);
      await Promise.all(Array.from({ length: 5 }, () => callback(payload)));
      assert.equal((await Order.findById(paid._id))?.status, "COMPLETED");

      const failed = await Order.create({ phoneNumber: "+243820000000", paymentPhone: "+243820000000", units: 5,
        price: 5000, currency: "CDF", network: "Airtel", offerId: "payment-fixture", vendeurId: String(seller._id),
        vendeurName: "Finance test", vendeurPhone: "+243820003001", clientId: "", depositId: "deposit-failed",
        status: "PENDING", affiliateVersion: 0 });
      const failedPayload = { clientReference: String(failed._id), depositId: "deposit-failed", status: "FAILED", amount: "5000", currency: "CDF" };
      assert.equal((await callback(failedPayload)).status, 200);
      assert.equal((await callback({ ...failedPayload, status: "COMPLETED" })).status, 409);
      assert.equal((await Order.findById(failed._id))?.status, "FAILED");
      const wallet = await new WalletService().getWalletDisponible(String(seller._id));
      assert.equal(wallet.ordersCount, 2, "the successful deposit adds one sale; a failed deposit adds none");
    });
  } finally {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await mongoose.disconnect();
    await repl.stop();
  }
});
