import { createHash } from "crypto";
import { ClientSession } from "mongoose";
import { Setting, ISetting } from "../../models/Setting";
import Retrait, { IRetrait } from "../../models/Retrait";
import { Order } from "../../models/Order";
import { FinancialOpening } from "../../models/FinancialOpening";
import User from "../../models/User";
import { roundMoney } from "./orderFinancialValues";
import { ConflictError, ValidationError } from "../../utils/errors";
import { FinancialRefund, reservedRefundStates } from "../../models/FinancialRefund";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { historicalEffects, historicalReviewEnabled, unreviewedIncome } from "./historicalEffects";
import { HistoricalDecision } from "../../models/HistoricalDecision";

export async function reviewedWithdrawalBase(w: any, setting: ISetting, session?: ClientSession): Promise<number | null> {
  if (w.financialSnapshot) return withdrawalBase(w, setting);
  const decision: any = await HistoricalDecision.findOne({ claimKey: "withdrawal:" + String(w._id), kind: "withdrawal" })
    .session(session || null).lean();
  if (!decision) return null;
  const d = decision.details;
  const owner = w.type === "cabunet" ? "cabunet" : "vendeur:" + String(w.vendeurId);
  if (decision.owner !== owner || decision.currency !== setting.baseCurrency || d?.currency !== w.currency ||
      d?.amount !== w.amount || !Number.isFinite(d?.baseAmount) || d.baseAmount <= 0)
    throw new ConflictError("Justificatif du retrait historique incompatible.");
  return d.baseAmount;
}

export function withdrawalQuote(setting: ISetting, currency: string) {
  if (!["CDF", "USD"].includes(currency)) throw new ValidationError("Devise de retrait invalide.");
  const rate = setting.getExchangeRate(currency);
  if (!Number.isFinite(rate) || rate <= 0) throw new ValidationError("Taux de change invalide.");
  const baseCurrency = setting.baseCurrency;
  const quoteId = createHash("sha256").update(JSON.stringify([baseCurrency, currency, rate])).digest("hex");
  return { currency, baseCurrency, rate, quoteId };
}

export function withdrawalValues(setting: ISetting, amount: number, currency: string, quoteId?: string) {
  const quote = withdrawalQuote(setting, currency);
  if (quoteId !== undefined && quoteId !== quote.quoteId)
    throw new ConflictError("Le taux de change a changé. Vérifiez les nouvelles conditions avant de confirmer.");
  if (!Number.isFinite(amount) || amount <= 0) throw new ValidationError("Montant de retrait invalide.");
  if (!Number.isSafeInteger(Math.round(amount * 100)) || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-7)
    throw new ValidationError("Le montant doit comporter au maximum deux décimales.");
  const baseAmount = roundMoney(amount / quote.rate);
  if (baseAmount <= 0) throw new ValidationError("Montant trop faible pour la précision financière.");
  return { amount, currency, baseCurrency: quote.baseCurrency, rate: quote.rate, baseAmount, recordedAt: new Date() };
}

export function withdrawalBase(w: Pick<IRetrait, "amount" | "currency" | "financialSnapshot" | "financialFeeSnapshot">, setting: ISetting) {
  if (w.financialSnapshot) {
    if (!Number.isFinite(w.financialSnapshot.rate) || w.financialSnapshot.rate <= 0 ||
      !Number.isFinite(w.financialSnapshot.baseAmount) || w.financialSnapshot.baseAmount <= 0 ||
      roundMoney(Number(w.financialFeeSnapshot?.walletDebit ?? w.amount) / w.financialSnapshot.rate) !== w.financialSnapshot.baseAmount ||
      w.financialSnapshot.baseCurrency !== setting.baseCurrency ||
      w.financialSnapshot.amount !== w.amount || w.financialSnapshot.currency !== w.currency)
      throw new ConflictError("Valeurs financières du retrait incohérentes. Rapprochement requis.");
    return w.financialSnapshot.baseAmount;
  }
  // Affichage historique seulement. Une nouvelle réservation exige un rapprochement.
  return setting.convertToBase(w.amount, w.currency || "CDF");
}

export function isReserved(w: Pick<IRetrait, "status" | "payoutInitiationState" | "payoutId" | "financialSnapshot">) {
  return w.status === "ACCEPTED" || (w.status === "PENDING" &&
    (!w.financialSnapshot || ["starting", "unknown", "accepted"].includes(w.payoutInitiationState || "") || !!w.payoutId));
}

// Lecture cohérente dans la transaction qui réserve le portefeuille.
export async function availableForReservation(owner: string, session?: ClientSession, excludeId?: string, ignoreDebt = false) {
  const setting = await Setting.findOne().session(session || null);
  if (!setting) throw new ConflictError("Configuration financière absente.");
  const platform = owner === "cabunet";
  const sellerIds = platform
    ? (await User.find({ role: "vendeur" }).select("_id").session(session || null).lean()).map(x => String(x._id))
    : [owner.replace(/^vendeur:/, "")];
  const orders = await Order.find({ vendeurId: { $in: sellerIds }, status: { $in: ["COMPLETED", "DELIVERED"] } })
    .select("_id price currency commercialSnapshot settlementSnapshot").session(session || null).lean();
  const openings = await FinancialOpening.find({ vendeurId: { $in: sellerIds } }).session(session || null).lean();
  const byOrder = new Map(openings.map(x => [String(x.orderId), x]));
  if (historicalReviewEnabled() && unreviewedIncome(orders, byOrder))
    throw new ConflictError("Des ventes historiques doivent être examinées avant un nouveau mouvement.");
  let income = 0;
  for (const order of orders) {
    const snap = byOrder.get(String(order._id)) || order.settlementSnapshot;
    if (snap && snap.baseCurrency !== setting.baseCurrency) throw new ConflictError("Devise de base incompatible.");
    const commission = order.commercialSnapshot?.commission ?? order.price * setting.commissionRate / 100;
    income += snap ? (platform ? snap.baseCommission : snap.baseSellerNet)
      : setting.convertToBase(platform ? commission : (order.commercialSnapshot?.sellerNet ?? order.price - commission), order.currency || "CDF");
  }
  const withdrawals = await Retrait.find(platform ? { type: "cabunet" } : { type: { $ne: "cabunet" }, vendeurId: sellerIds[0] })
    .session(session || null);
  let debits = 0;
  let reservedWithdrawals = 0;
  let reservedRefunds = 0;
  for (const w of withdrawals) {
    if (String(w._id) === excludeId || (w.status !== "COMPLETED" && !isReserved(w))) continue;
    const base = await reviewedWithdrawalBase(w, setting, session);
    if (base === null)
      throw new ConflictError("Un retrait historique engagé ou terminé nécessite un rapprochement financier.");
    debits += base;
    if (isReserved(w)) reservedWithdrawals += base;
  }
  if (platform) {
    if (historicalReviewEnabled()) {
      const legacy = await Retrait.find({ type: { $ne: "cabunet" }, financialSnapshot: null,
        status: { $in: ["COMPLETED", "ACCEPTED", "PENDING"] } }).session(session || null).lean();
      for (const w of legacy) if ((w.status === "COMPLETED" || isReserved(w)) &&
        await reviewedWithdrawalBase(w, setting, session) === null)
        throw new ConflictError("Un retrait historique doit être examiné avant un nouveau mouvement.");
    }
    const sellerWithdrawals = await Retrait.find({ type: "vendeur", "financialFeeSnapshot.platformFeeBase": { $gt: 0 } }).session(session || null);
    for (const w of sellerWithdrawals)
      if (w.status === "COMPLETED" || isReserved(w)) {
        debits += w.financialFeeSnapshot!.platformFeeBase;
        if (isReserved(w) && w.type !== "cabunet") reservedWithdrawals += w.financialFeeSnapshot!.platformFeeBase;
      }
  }
  const refunds: any[] = await FinancialRefund.find({ state: { $in: reservedRefundStates },
    ...(platform ? {} : { sellerId: sellerIds[0] }) }).session(session || null).lean();
  for (const refund of refunds) {
    if (refund.baseCurrency !== setting.baseCurrency) throw new ConflictError("Devise de remboursement incompatible.");
    const reserve = platform ? (refund.allocation?.platformReserve ?? refund.platformBase)
      : (refund.allocation?.sellerReserve ?? refund.sellerBase);
    debits += reserve;
    reservedRefunds += reserve;
  }
  const adjustments: any[] = await RefundAdjustment.find(platform ? {} : { sellerId: sellerIds[0] })
    .session(session || null).lean();
  let debt = 0;
  for (const a of adjustments) {
    if (a.currency !== setting.baseCurrency) throw new ConflictError("Devise d'ajustement incompatible.");
    if (a.feeConflict) throw new ConflictError("Frais de remboursement contradictoires. Rapprochement requis.");
    if (platform) debits += a.platformDebit - (a.platformCredit || 0) + (a.pendingPlatformFee || 0);
    else {
      income += a.sellerCredit;
      debits += a.recovered + (a.sellerDebit || 0) + (a.pendingSellerFee || 0);
      debt += roundMoney(a.debtInitial - a.recovered);
    }
  }
  const historical = await historicalEffects(owner, setting.baseCurrency, session);
  if (historical.blocked) throw new ConflictError("Portefeuille suspendu pour examen historique.");
  income += historical.delta;
  const raw = Math.round((income - debits) * 100) / 100;
  const available = Math.max(0, raw - (ignoreDebt ? 0 : Math.min(Math.max(0, raw), roundMoney(debt))));
  return { setting, available: roundMoney(available), raw, debt: roundMoney(debt),
    reservedWithdrawals: roundMoney(reservedWithdrawals), reservedRefunds: roundMoney(reservedRefunds) };
}
