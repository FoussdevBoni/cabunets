import mongoose, { ClientSession } from "mongoose";
import { Order } from "../../models/Order";
import Retrait from "../../models/Retrait";
import User from "../../models/User";
import { Setting } from "../../models/Setting";
import { FinancialOpening } from "../../models/FinancialOpening";
import { FinancialRefund } from "../../models/FinancialRefund";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { HistoricalDecision } from "../../models/HistoricalDecision";
import { CabupayFeeEvent } from "./cabupayFeeEvidence";
import { feeEvidenceStatus } from "./cabupayFeeEvidence";
import { digest, reconcile } from "./financialReconciliationEngine";
import { ConflictError, ValidationError } from "../../utils/errors";
import { isReserved } from "./withdrawalAccounting";

export const validOwner = (owner: unknown): owner is string => typeof owner === "string" &&
  (owner === "cabunet" || /^vendeur:[a-f0-9]{24}$/.test(owner));
export const HISTORICAL_COLLECTION_LIMIT = 4000;
export async function boundedHistoricalQuery(query: any, session: ClientSession): Promise<any[]> {
  const rows = await query.sort({ _id: 1 }).limit(HISTORICAL_COLLECTION_LIMIT + 1).maxTimeMS(15000).session(session).lean();
  if (rows.length > HISTORICAL_COLLECTION_LIMIT) throw new ConflictError(
    "Diagnostic incomplet : limite de 4 000 lignes dépassée. Sélectionner un vendeur si possible ou examiner une copie isolée.",
    "HISTORICAL_SCOPE_INCOMPLETE");
  return rows;
}
const bounded = boundedHistoricalQuery;
// Lecture d'un instantané cohérent. Le périmètre complet reste nécessaire aux soldes.
export async function historicalSnapshot(owner: string, session: ClientSession) {
  if (!validOwner(owner)) throw new ValidationError("Portefeuille invalide.");
  const platform = owner === "cabunet", seller = platform ? undefined : owner.slice(8);
  const setting = await Setting.findOne().sort({ _id: 1 }).select("baseCurrency commissionRate exchangeRates")
    .session(session).lean();
  if (!setting) throw new ConflictError("Configuration financière absente.");
  const users = await bounded(User.find({ role: "vendeur", ...(seller ? { _id: seller } : {}) }).select("_id"), session);
  if (seller && !users.length) throw new ValidationError("Vendeur introuvable.");
  const orders = await bounded(Order.find(seller ? { vendeurId: seller } : {})
    .select("_id vendeurId price currency status depositId depositPaymentStatus paymentConfirmedAt deliveredAt commercialSnapshot settlementSnapshot financialFeeSnapshot"), session);
  const withdrawals = await bounded(Retrait.find(seller ? { vendeurId: seller, type: { $ne: "cabunet" } } : {})
    .select("_id vendeurId type amount currency status payoutId payoutInitiationState payoutInitiationAt validatedAt rejectedAt financialSnapshot financialFeeSnapshot reconciliation"), session);
  const openings = await bounded(FinancialOpening.find(seller ? { vendeurId: seller } : {}), session);
  const refunds = await bounded(FinancialRefund.find(seller ? { sellerId: seller } : {})
    .select("_id orderId sellerId state amount currency baseCurrency sellerBase platformBase allocation series reviewRequired confirmedRefundFee createdAt updatedAt"), session);
  const adjustments = await bounded(RefundAdjustment.find(seller ? { sellerId: seller } : {}), session);
  const historical = await bounded(HistoricalDecision.find(seller ? { owner } : {}), session);
  const refs = [...orders.map(o => String(o._id)), ...withdrawals.map(w => String(w._id))];
  const fees = await bounded(CabupayFeeEvent.find({ reference: { $in: refs } })
    .select("_id kind transactionId reference payload state receivedAt"), session);
  const data = { setting, sellers: users.map(u => String(u._id)), orders, withdrawals, openings, refunds, adjustments, historical, fees };
  return { ...data, hash: digest({ version: "B6.1", owner, ...data }) };
}
export async function readHistoricalSnapshot(owner: string) {
  const session = await mongoose.startSession();
  try {
    let result!: Awaited<ReturnType<typeof historicalSnapshot>>;
    await session.withTransaction(async () => { result = await historicalSnapshot(owner, session); },
      { readConcern: { level: "snapshot" }, readPreference: "primary", writeConcern: { w: "majority" } });
    return result;
  } finally { await session.endSession(); }
}
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const close = (a: number, b: number) => Math.abs(a - b) < 0.011;
export function historicalDiagnostic(data: Awaited<ReturnType<typeof historicalSnapshot>>, owner: string) {
  const base = data.setting.baseCurrency;
  const openings = new Map(data.openings.map(o => [String(o.orderId), o]));
  const rows: any[] = [];
  const add = (kind: string, id: string, currency: string | null | undefined, date: unknown, classification: string, reasons: string[], state: string, values: Record<string, unknown> = {}) => {
    rows.push({ id: digest([kind, id, reasons]).slice(0, 24), sourceKind: kind, sourceId: id,
      currency: currency || null, date: date || null, classification, reasons, state, ...values });
  };
  const deposits = new Map<string, string>();
  for (const o of data.orders) {
    const id = String(o._id), opening = openings.get(id), snap: any = opening || o.settlementSnapshot;
    if (o.depositId) {
      if (deposits.has(o.depositId)) add("order", id, o.currency, o.paymentConfirmedAt, "conflict", ["duplicate_deposit"], o.status);
      else deposits.set(o.depositId, id);
    }
    const reasons: string[] = [];
    if (!["COMPLETED", "DELIVERED"].includes(o.status)) {
      if (o.depositPaymentStatus === "COMPLETED") add("order", id, o.currency, o.paymentConfirmedAt, "unknown", ["paid_not_eligible"], o.status);
      continue;
    }
    if (!o.commercialSnapshot && !opening) reasons.push("commission_missing");
    if (!snap) reasons.push("exchange_snapshot_missing");
    if (!o.paymentConfirmedAt) reasons.push("financial_date_missing");
    if (!o.depositId || o.depositPaymentStatus !== "COMPLETED") reasons.push("payment_evidence_missing");
    if (o.financialFeeSnapshot == null) reasons.push("fees_unknown");
    const conflict = !!snap && (snap.baseCurrency !== base || !finite(snap.baseAmount) || !finite(snap.baseCommission) ||
      !finite(snap.baseSellerNet) || !close(snap.baseAmount, snap.baseCommission + snap.baseSellerNet) ||
      (!!opening && (opening.vendeurId !== String(o.vendeurId) || opening.currency !== o.currency)));
    if (conflict) reasons.push("snapshot_conflict");
    const rate = o.currency === base ? 1 : data.setting.exchangeRates?.find(r => r.currency === o.currency && r.isActive)?.rate;
    const canEstimate = finite(o.price) && finite(data.setting.commissionRate) && finite(rate) && rate > 0;
    const classification = conflict ? "conflict" : opening?.historicalClassification === "verified" && opening.evidenceHash ? "verified"
      : opening && (!opening.historicalClassification || opening.historicalClassification === "estimated") ? "estimated"
      : snap ? "calculable" : canEstimate ? "estimated" : "unknown";
    if (opening) reasons.push("already_opened");
    if (typeof o.price === "number" && o.price < 0) reasons.push("negative_amount");
    add("order", id, o.currency, o.paymentConfirmedAt, classification, reasons, opening ? "opening" : o.status,
      { amount: finite(o.price) ? o.price : null, commission: opening?.commission ?? o.commercialSnapshot?.commission ?? null,
        sellerNet: opening?.sellerNet ?? o.commercialSnapshot?.sellerNet ?? null, baseCurrency: snap?.baseCurrency || null,
        conversionRate: opening?.historicalRate ?? o.settlementSnapshot?.rate ?? null,
        conversionDate: opening?.referenceDate || null, baseAmount: snap?.baseAmount ?? null,
        evidenceHash: opening?.evidenceHash || null, openingId: opening ? String(opening._id) : null });
  }
  for (const w of data.withdrawals) {
    if (w.status !== "COMPLETED" && !isReserved(w) && w.status !== "REJECTED") continue;
    const review = data.historical.find(d => d.kind === "withdrawal" && d.sourceId === String(w._id));
    const s = w.financialSnapshot || (review ? { ...review.details, baseCurrency: review.currency } : null), reasons: string[] = [];
    if (!s) reasons.push("withdrawal_snapshot_missing");
    if (!w.validatedAt && w.status === "COMPLETED") reasons.push("financial_date_missing");
    if (!w.reconciliation?.lastVerifiedAt) reasons.push("withdrawal_evidence_missing");
    const conflict = !!s && (s.baseCurrency !== base || s.currency !== w.currency || s.amount !== w.amount ||
      !finite(s.baseAmount) || !finite(s.rate) || s.rate === 0);
    if (conflict) reasons.push("snapshot_conflict");
    const uncertain = isReserved(w) && (!w.financialSnapshot || ["starting", "unknown", "accepted"].includes(w.payoutInitiationState));
    if (uncertain) reasons.push("withdrawal_uncertain_reserved");
    add("withdrawal", String(w._id), w.currency, w.validatedAt, conflict ? "conflict" : s ? "calculable" :
      finite(w.amount) && w.currency ? "estimated" : "unknown", reasons, uncertain ? "uncertain" : w.status,
      { amount: w.amount, baseCurrency: s?.baseCurrency || null, conversionRate: s?.rate ?? null,
        baseAmount: s?.baseAmount ?? null, evidenceHash: review?.evidenceHash || null });
  }
  for (const r of data.refunds) {
    const reasons = [];
    if (r.reviewRequired || r.state === "REVIEW") reasons.push("refund_conflict");
    if (["UNKNOWN", "PROCESSING", "SUBMITTING"].includes(r.state)) reasons.push("refund_uncertain");
    if (r.confirmedRefundFee == null) reasons.push("refund_fee_unknown");
    add("refund", String(r._id), r.currency, r.createdAt, reasons.includes("refund_conflict") ? "conflict" :
      r.state === "COMPLETED" ? "calculable" : "unknown", reasons, r.state,
      { amount: r.amount, baseCurrency: r.baseCurrency, sellerBase: r.sellerBase, platformBase: r.platformBase });
  }
  for (const a of data.adjustments) add("adjustment", String(a._id), a.currency, a.createdAt,
    a.feeConflict ? "conflict" : "calculable", a.feeConflict ? ["adjustment_conflict"] : [], "recorded");
  const groups = new Map<string, any[]>();
  for (const fee of data.fees) {
    const key = fee.kind + ":" + fee.transactionId;
    groups.set(key, [...(groups.get(key) || []), fee]);
  }
  for (const [key, events] of groups) {
    const level = feeEvidenceStatus(events).level;
    add("fee", String(events[0]._id), null, events[0].receivedAt,
      level === "conflict" ? "conflict" : level === "confirmed" ? "verified" : level === "estimated" ? "estimated" : "unknown",
      ["fee_" + level], key);
  }
  for (const d of data.historical) add("decision", String(d._id), d.currency, d.approvedAt, d.classification,
    [d.kind], d.kind);
  const report = reconcile(data, owner === "cabunet" ? {} : { seller: owner.slice(8) });
  const balance = owner === "cabunet" ? report.platformBalance : report.sellerBalances.find(b => b.id === owner.slice(8));
  const classificationSummary = rows.reduce((counts: Record<string, number>, row) => {
    counts[row.classification] = (counts[row.classification] || 0) + 1; return counts;
  }, {});
  return { hash: data.hash, owner, baseCurrency: base, balance: balance || null, rows, classificationSummary,
    totalsByCurrency: report.totalsByCurrency, refunds: report.refunds, adjustments: report.refundAdjustments,
    issues: report.issues, decisions: report.historicalDecisions };
}
