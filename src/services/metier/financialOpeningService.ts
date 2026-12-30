import { createHash } from "crypto";
import mongoose, { ClientSession } from "mongoose";
import { Order } from "../../models/Order";
import Retrait from "../../models/Retrait";
import { Setting } from "../../models/Setting";
import { FinancialOpening, FinancialOpeningBatch } from "../../models/FinancialOpening";
import { roundMoney } from "./orderFinancialValues";
import { isReserved, withdrawalBase } from "./withdrawalAccounting";

// Lecture seule. Les valeurs issues du calcul courant sont des estimations
// de transition, jamais une reconstruction des taux historiques.
export async function simulateFinancialOpening(session?: ClientSession) {
  const setting = await Setting.findOne().session(session || null);
  if (!setting) throw new Error("Configuration financière absente.");
  const orders = await Order.find().select("_id vendeurId price currency status commercialSnapshot settlementSnapshot")
    .sort({ _id: 1 }).session(session || null).lean();
  const withdrawals = await Retrait.find().select("_id vendeurId type amount currency status payoutInitiationState payoutInitiationAt payoutId financialSnapshot")
    .sort({ _id: 1 }).session(session || null).lean();
  const openings = await FinancialOpening.find().sort({ orderId: 1 }).session(session || null).lean();
  const existing = new Map(openings.map(x => [String(x.orderId), x]));
  const issues: string[] = [];
  const pending: string[] = [];
  const sales: Array<{ orderId: string; vendeurId: string; source: string; baseAmount: number; baseCommission: number; baseSellerNet: number }> = [];
  const payouts: Array<{ id: string; owner: string; status: string; state?: string; amount: number; currency: string; baseAmount: number }> = [];
  const lines: Array<{
    orderId: string; vendeurId: string; currency: string; commission: number; sellerNet: number;
    baseCurrency: string; baseAmount: number; baseCommission: number; baseSellerNet: number;
  }> = [];
  const balances: Record<string, { sales: number; commission: number; sellerNet: number; completed: number; reserved: number; uncertain: number; available: number }> = {};
  const balance = (key: string) => balances[key] ||= { sales: 0, commission: 0, sellerNet: 0, completed: 0, reserved: 0, uncertain: 0, available: 0 };
  const convert = (amount: number, currency: string) => {
    const rate = setting.getExchangeRate(currency);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("Taux invalide");
    return amount / rate;
  };
  for (const order of orders) {
    const id = String(order._id);
    if (order.status === "PENDING") {
      pending.push(id);
      if (!order.commercialSnapshot) issues.push("Commande en attente sans commission historique : " + id);
    }
    if (!["COMPLETED", "DELIVERED"].includes(order.status)) continue;
    try {
      const currency = order.currency || "CDF";
      const opening = existing.get(id);
      const snap = opening || order.settlementSnapshot;
      if (snap && snap.baseCurrency !== setting.baseCurrency) throw new Error("Devise de base incompatible");
      const commission = opening?.commission ?? order.commercialSnapshot?.commission ?? order.price * setting.commissionRate / 100;
      const sellerNet = opening?.sellerNet ?? order.commercialSnapshot?.sellerNet ?? order.price - commission;
      const grossBase = snap?.baseAmount ?? convert(order.price, currency);
      const commissionBase = snap?.baseCommission ?? convert(commission, currency);
      const netBase = snap?.baseSellerNet ?? convert(sellerNet, currency);
      sales.push({ orderId: id, vendeurId: order.vendeurId, source: opening ? "opening" : snap ? "snapshot" : "legacy-estimate",
        baseAmount: grossBase, baseCommission: commissionBase, baseSellerNet: netBase });
      const b = balance("vendeur:" + order.vendeurId);
      b.sales += grossBase; b.commission += commissionBase; b.sellerNet += netBase;
      if (!snap) {
        issues.push("Valeurs historiques non prouvées, estimation à valider : " + id);
        const baseAmount = roundMoney(grossBase);
        const baseCommission = Math.min(baseAmount, roundMoney(commissionBase));
        const proposedCommission = Math.min(order.price, roundMoney(commission));
        lines.push({ orderId: id, vendeurId: order.vendeurId, currency, commission: proposedCommission,
          sellerNet: Number((order.price - proposedCommission).toPrecision(15)), baseCurrency: setting.baseCurrency,
          baseAmount, baseCommission, baseSellerNet: roundMoney(baseAmount - baseCommission) });
      }
    } catch { issues.push("Commande non convertible ou invalide : " + id); }
  }
  const platform = balance("cabunets");
  for (const [key, b] of Object.entries(balances)) {
    if (key !== "cabunets") { platform.sales += b.sales; platform.commission += b.commission; }
  }
  for (const w of withdrawals) {
    const reserved = isReserved(w);
    if (w.status !== "COMPLETED" && !reserved) continue;
    try {
      const b = balance(w.type === "cabunet" ? "cabunets" : "vendeur:" + String(w.vendeurId));
      const amount = withdrawalBase(w, setting);
      if (!w.financialSnapshot) issues.push("Retrait historique à rapprocher, estimation d'affichage : " + w._id);
      payouts.push({ id: String(w._id), owner: w.type === "cabunet" ? "cabunets" : "vendeur:" + String(w.vendeurId),
        status: w.status, state: w.payoutInitiationState, amount: w.amount, currency: w.currency || "CDF", baseAmount: amount });
      if (w.status === "COMPLETED") b.completed += amount;
      else if (w.payoutInitiationState === "unknown") b.uncertain += amount;
      else b.reserved += amount;
    } catch { issues.push("Retrait non convertible ou invalide : " + w._id); }
  }
  for (const [key, b] of Object.entries(balances)) {
    b.available = (key === "cabunets" ? b.commission : b.sellerNet) - b.completed - b.reserved - b.uncertain;
    if (b.available < -0.005) issues.push("Solde négatif à rapprocher : " + key);
  }
  const source = { baseCurrency: setting.baseCurrency, commissionRate: setting.commissionRate,
    rates: setting.exchangeRates.map(r => ({ currency: r.currency, rate: r.rate, isActive: r.isActive })),
    orders, withdrawals, openings };
  // Retirer les métadonnées Mongoose des documents avant le calcul du hash.
  const hash = createHash("sha256").update(JSON.stringify(source)).digest("hex");
  return { hash, baseCurrency: setting.baseCurrency, balances, sales, payouts, lines, pending, issues };
}

// Aucun appel automatique. La validation doit porter sur le rapport exact.
// Les lignes uniques remplacent les ventes correspondantes dans le portefeuille.
export async function approveFinancialOpening(expectedHash: string, approvedBy: string) {
  // L'ancien lot de simulation reste réservé aux copies isolées. Les décisions
  // administratives utilisent le registre documenté par contribution.
  if (!mongoose.connection.name?.endsWith("_isolated"))
    throw new Error("Validation historique documentée requise hors copie isolée.");
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || !approvedBy?.trim())
    throw new Error("Validation humaine et empreinte du rapport requises.");
  const prior = await FinancialOpeningBatch.findOne({ hash: expectedHash });
  if (prior) return { alreadyApproved: true, count: prior.count };
  await Promise.all([FinancialOpening.createIndexes(), FinancialOpeningBatch.createIndexes()]);
  const session = await Order.startSession();
  try {
    let count = 0;
    await session.withTransaction(async () => {
      const report = await simulateFinancialOpening(session);
      if (report.hash !== expectedHash) throw new Error("Le rapport a changé. Une nouvelle validation est requise.");
      if (report.issues.some(x => !x.startsWith("Valeurs historiques non prouvées") &&
        !x.startsWith("Commande en attente sans commission historique") &&
        !x.startsWith("Retrait historique à rapprocher")))
        throw new Error("Des incohérences doivent être arbitrées avant validation.");
      const approvedAt = new Date();
      count = report.lines.length;
      if (count) await FinancialOpening.insertMany(report.lines.map(line => ({
        ...line, approvalHash: expectedHash, approvedBy: approvedBy.trim(), approvedAt,
        historicalClassification: "estimated"
      })), { session });
      await FinancialOpeningBatch.create([{ hash: expectedHash, approvedBy: approvedBy.trim(), approvedAt, count }], { session });
    });
    return { alreadyApproved: false, count };
  } finally { await session.endSession(); }
}
