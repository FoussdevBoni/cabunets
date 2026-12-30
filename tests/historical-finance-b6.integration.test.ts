import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { refundProgress } from "../src/services/metier/refundProgress";

test("B5.2 projection des montants confirmés et engagés", () => {
  const record = { amount: "100", series: true, state: "COMPLETED" };
  assert.deepEqual(refundProgress(record, [{ amount: "30", state: "COMPLETED", verifiedFinal: true },
    { amount: "20", state: "UNKNOWN", active: true }]),
  { paid: "100.00", completed: "30.00", committed: "20.00", remaining: "50.00", status: "partial" });
  assert.equal(refundProgress({ amount: "100", state: "COMPLETED" }).status, "full");
  assert.throws(() => refundProgress(record, [{ amount: "101", state: "COMPLETED", verifiedFinal: true }]));
});

test("B6 décisions historiques sur replica isolé", { timeout: 360000 }, async t => {
  process.env.HISTORICAL_FINANCE_ENABLED = "true";
  process.env.JWT_SECRET = "b6-isolated-fixture-secret-only";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "b6-isolated-fixture-key";
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ ip: "127.0.0.1", launchTimeout: 90000 }] });
  try {
    await mongoose.connect(repl.getUri("historical_b6_isolated"));
    const { default: User } = await import("../src/models/User");
    const { Order } = await import("../src/models/Order");
    const { default: Retrait } = await import("../src/models/Retrait");
    const { Setting } = await import("../src/models/Setting");
    const { FinancialOpening } = await import("../src/models/FinancialOpening");
    const { HistoricalDecision, HistoricalEvidence } = await import("../src/models/HistoricalDecision");
    const svc = await import("../src/services/metier/historicalDecisionService");
    const { availableForReservation } = await import("../src/services/metier/withdrawalAccounting");
    const { walletService } = await import("../src/services/metier/walletService");
    await Promise.all([FinancialOpening.init(), HistoricalDecision.init(), HistoricalEvidence.init()]);
    const setting = await Setting.getDefault();
    setting.commissionRate = 10; await setting.save();
    const seller = await User.create({ email: "historical@fixture.invalid", password: "test", role: "vendeur" });
    const sellerId = String(seller._id), owner = "vendeur:" + sellerId, actor = String(new mongoose.Types.ObjectId());
    const order: any = await Order.create({ phoneNumber: "243812345678", units: 1, price: 100, currency: "USD",
      network: "Airtel", correspondent: "AIRTEL_COD", offerId: "test", vendeurId: sellerId, vendeurName: "Test",
      status: "COMPLETED", depositPaymentStatus: "COMPLETED", depositId: randomUUID() });
    const orderId = String(order._id);
    async function evidence(n: number) {
      return String((await HistoricalEvidence.create({ owner: actor, attachment: "cabunets-private:financial-evidence/" +
        actor + "/" + randomUUID() + ".pdf", sha256: String(n).padStart(64, "0"), reference: "Pièce fictive " + n }))._id);
    }
    const opening: any = { requestId: randomUUID(), owner, kind: "opening", sourceKind: "order", sourceId: orderId,
      classification: "calculable", reason: "Calcul sur justificatif fictif", evidenceId: await evidence(1),
      commission: "10", sellerNet: "90", rate: "1" };
    const approve = async (p: any) => {
      const preview: any = await svc.previewHistorical(p);
      return svc.approveHistorical(p, preview.proposalHash, "APPROUVER LA DÉCISION", actor);
    };
    await t.test("diagnostic sans écriture et données inconnues explicites", async () => {
      const report = await svc.diagnoseHistorical(owner);
      assert.equal(report.rows.find((r: any) => r.sourceId === orderId)?.classification, "estimated");
      assert.equal(await HistoricalDecision.countDocuments(), 0);
      assert.equal(await FinancialOpening.countDocuments(), 0);
      assert.equal((await availableForReservation(owner)).available, 90);
      assert.equal((await walletService.getWalletDisponible(sellerId)).totalInBase.wallet, 90);
      const filtered = await svc.diagnoseHistorical(owner, { classification: "unknown", limit: "1" });
      assert.equal(filtered.rows.length, 0);
    });
    let openingHash = "";
    await t.test("simulation, contrôle de concurrence et répétition", async () => {
      const preview: any = await svc.previewHistorical(opening); openingHash = preview.proposalHash;
      assert.equal(preview.proposedSignedBalance, 90);
      const results = await Promise.allSettled([svc.approveHistorical(opening, openingHash, "APPROUVER LA DÉCISION", actor),
        svc.approveHistorical({ ...opening, requestId: randomUUID() }, openingHash, "APPROUVER LA DÉCISION", actor)]);
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      assert.equal(await FinancialOpening.countDocuments(), 1);
      const stored: any = await HistoricalDecision.findOne({ kind: "opening" }).lean();
      if (stored.requestId === opening.requestId)
        assert.equal((await svc.approveHistorical(opening, openingHash, "APPROUVER LA DÉCISION", actor)).alreadyApproved, true);
      assert.equal((await availableForReservation(owner)).available, 90);
    });
    await t.test("correction et compensation sans double comptage", async () => {
      const credit = { requestId: randomUUID(), owner, kind: "credit", sourceKind: "order", sourceId: orderId,
        classification: "verified", reason: "Correction fictive distincte", evidenceId: await evidence(2), amount: "5" };
      const result = await approve(credit);
      assert.equal((await availableForReservation(owner)).available, 95);
      await assert.rejects(svc.previewHistorical({ ...credit, requestId: randomUUID() }));
      await approve({ requestId: randomUUID(), owner, kind: "compensation", sourceKind: "decision", sourceId: result.id,
        classification: "verified", reason: "Rectification fictive", evidenceId: await evidence(3) });
      assert.equal((await availableForReservation(owner)).available, 90);
      assert.equal((await walletService.getWalletDisponible(sellerId)).totalInBase.wallet, 90);
    });
    await t.test("suspension et levée documentées", async () => {
      const hold = await approve({ requestId: randomUUID(), owner, kind: "hold", sourceKind: "order", sourceId: orderId,
        classification: "unknown", reason: "Pièce manquante" });
      await assert.rejects(availableForReservation(owner));
      assert.equal((await walletService.getWalletDisponible(sellerId)).totalInBase.wallet, 0);
      await approve({ requestId: randomUUID(), owner, kind: "resolve", sourceKind: "decision", sourceId: hold.id,
        classification: "verified", reason: "Examen fictif terminé", evidenceId: await evidence(4) });
      assert.equal((await availableForReservation(owner)).available, 90);
    });
    await t.test("retrait incertain conservé et conversion historique documentée", async () => {
      const w: any = await Retrait.create({ vendeurId: sellerId, type: "vendeur", amount: 20, currency: "USD",
        status: "PENDING", methodPayment: { type: "Momo", number: "test", intitule: "test" } });
      assert.equal((await availableForReservation(owner)).available, 90);
      await Retrait.updateOne({ _id: w._id }, { $set: { payoutInitiationState: "unknown", payoutInitiationAt: new Date() } });
      assert.equal((await availableForReservation(owner)).available, 70);
      await approve({ requestId: randomUUID(), owner, kind: "withdrawal", sourceKind: "withdrawal", sourceId: String(w._id),
        classification: "calculable", reason: "Débit et taux justifiés", evidenceId: await evidence(5), rate: "1", walletDebit: "20" });
      assert.equal((await availableForReservation(owner)).available, 70);
      assert.equal((await Retrait.findById(w._id))!.status, "PENDING");
      assert.equal((await walletService.getWalletDisponible(sellerId)).totalInBase.wallet, 70);
      await approve({ requestId: randomUUID(), owner, kind: "debit", sourceKind: "withdrawal", sourceId: String(w._id),
        classification: "verified", reason: "Écart fictif examiné", evidenceId: await evidence(6), amount: "80" });
      const balance = await availableForReservation(owner);
      assert.equal(balance.raw, -10); assert.equal(balance.available, 0);
      const report = await svc.diagnoseHistorical(owner);
      assert.equal(report.balance?.modeledSigned, -10);
      assert.equal((await walletService.getWalletDisponible(sellerId)).historical?.signedBalance, -10);
    });
    await t.test("isolation, preuves et périmètre périmé", async () => {
      const other = await User.create({ email: "other@fixture.invalid", password: "test", role: "vendeur" });
      await assert.rejects(svc.previewHistorical({ ...opening, requestId: randomUUID(), owner: "vendeur:" + other._id }));
      await assert.rejects(svc.previewHistorical({ ...opening, requestId: randomUUID(), evidenceId: String(new mongoose.Types.ObjectId()) }));
      await assert.rejects(svc.approveHistorical(opening, openingHash, "NON", actor));
      const hold = { requestId: randomUUID(), owner, kind: "conflict", sourceKind: "order", sourceId: orderId,
        classification: "conflict", reason: "Contradiction fictive" };
      const p: any = await svc.previewHistorical(hold);
      await Setting.updateOne({ _id: setting._id }, { $set: { commissionRate: 11 } });
      await assert.rejects(svc.approveHistorical(hold, p.proposalHash, "APPROUVER LA DÉCISION", actor));
    });
    await t.test("routes réservées à l’administration et justificatifs privés", async () => {
      const express = (await import("express")).default;
      const jwt = (await import("jsonwebtoken")).default;
      const { Admin } = await import("../src/models/Admin");
      const { Vendeur } = await import("../src/models/Vendeur");
      const admin = await User.create({ email: "admin-b6@fixture.invalid", password: "test", role: "admin" });
      await Admin.create({ _id: admin._id });
      await Vendeur.create({ _id: seller._id, whatsappNumber: "+243810000001", paymentAmount: 0 });
      const app = express(); app.use(express.json());
      app.use("/history", (await import("../src/routes/metier/historicalFinanceRoutes")).default);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>(resolve => server.on("listening", resolve));
      try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const base = `http://127.0.0.1:${address.port}/history`;
        const headers = (user: any) => ({ Authorization: "Bearer " + jwt.sign({ id: String(user._id), role: user.role },
          process.env.JWT_SECRET!, { expiresIn: "1h" }) });
        assert.equal((await fetch(base + "/owners")).status, 401);
        assert.equal((await fetch(base + "/owners", { headers: headers(seller) })).status, 403);
        assert.equal((await fetch(base + "/evidence", { headers: headers(seller) })).status, 403);
        assert.equal((await fetch(base + "/owners", { headers: headers(admin) })).status, 200);
        assert.equal((await fetch(base + "/evidence/not-an-id", { headers: headers(admin) })).status, 400);
      } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    });
    await t.test("S03.5 limite historique réelle et périmètre vendeur réduit", async () => {
      const large = await User.create({ email: "large@fixture.invalid", password: "test", role: "vendeur" });
      const largeOwner = "vendeur:" + large._id;
      const rows = Array.from({ length: 4000 }, () => ({ _id: new mongoose.Types.ObjectId(), vendeurId: String(large._id), status: "PENDING" }));
      await Order.collection.insertMany(rows as any);
      const exact = await svc.diagnoseHistorical(largeOwner);
      assert.equal(exact.total, 0);
      await Order.collection.insertOne({ _id: new mongoose.Types.ObjectId(), vendeurId: String(large._id), status: "PENDING" } as any);
      const incomplete = (e: any) => e.code === "HISTORICAL_SCOPE_INCOMPLETE";
      await assert.rejects(svc.diagnoseHistorical(largeOwner), incomplete);
      const proposal = { requestId: randomUUID(), owner: largeOwner, kind: "hold", sourceKind: "order",
        sourceId: String(rows[0]._id), classification: "unknown", reason: "Test de limite isolé" };
      await assert.rejects(svc.previewHistorical(proposal), incomplete);
      await assert.rejects(svc.approveHistorical(proposal, "a".repeat(64), "APPROUVER LA DÉCISION", actor), incomplete);
      assert.equal(await HistoricalDecision.countDocuments({ owner: largeOwner }), 0);
      assert.ok(await svc.diagnoseHistorical(owner));
    });
  } finally { await mongoose.disconnect(); await repl.stop(); }
});
