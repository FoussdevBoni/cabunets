import Retrait from "../../models/Retrait";
import { Setting } from "../../models/Setting";
import { roundMoney } from "./orderFinancialValues";

export type PayoutEvidence = { clientReference: string; payoutId: string; amount: string | number; currency: string;
  status: "COMPLETED" | "FAILED"; resolution: "provider_final" | "initiation_rejected"; providerTransactionId?: string; verifiedAt?: Date };

// Called exclusively with authenticated gateway evidence, from the inbox or an explicit verified read.
export async function applyVerifiedWithdrawal(p: PayoutEvidence): Promise<number> {
  if (!p || !/^[a-f0-9]{24}$/i.test(p.clientReference || "") ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(p.payoutId || "") ||
    !["COMPLETED", "FAILED"].includes(p.status) || !["provider_final", "initiation_rejected"].includes(p.resolution) ||
    p.resolution === "initiation_rejected" && p.status !== "FAILED" ||
    !/^\d{1,18}(?:\.\d{1,4})?$/.test(String(p.amount))) return 400;
  const w = await Retrait.findById(p.clientReference);
  if (!w) return 503;
  if (w.payoutId && w.payoutId !== p.payoutId || Number(p.amount) !== w.amount || p.currency !== w.currency) {
    await Retrait.updateOne({ _id: w._id }, { $set: {
      "reconciliation.reviewRequired": true, "reconciliation.reviewReason": "IDENTITY_OR_AMOUNT_MISMATCH" } });
    return 409;
  }
  const target = p.status === "COMPLETED" ? "COMPLETED" : "REJECTED";
  if (["COMPLETED", "REJECTED"].includes(w.status)) {
    if (w.status === target) return 200;
    await Retrait.updateOne({ _id: w._id }, { $set: { "reconciliation.reviewRequired": true, "reconciliation.reviewReason": "CONFLICTING_RESULTS" } });
    return 409;
  }
  if (!(w.status === "ACCEPTED" || w.status === "PENDING" && (w.payoutInitiationState || w.payoutId))) return 409;
  const legacy = !w.financialSnapshot;
  if (!w.payoutInitiationState || w.type === "vendeur" && !w.vendeurId) {
    await Retrait.updateOne({ _id: w._id, status: { $in: ["PENDING", "ACCEPTED"] } }, {
      $set: { "reconciliation.reviewRequired": true, "reconciliation.reviewReason": "HISTORICAL_REVIEW_REQUIRED" } });
    return 200;
  }
  const reason = w.reconciliation?.reviewReason;
  const legacySnapshotReason = legacy && ["HISTORICAL_REVIEW_REQUIRED", "FINANCIAL_REVIEW_REQUIRED"].includes(reason || "");
  if (reason && !legacySnapshotReason) return 409;
  const snapshot = w.financialSnapshot;
  const setting = await Setting.findOne().select("baseCurrency");
  if (legacy ? (!Number.isFinite(w.amount) || w.amount <= 0 || !["CDF", "USD"].includes(w.currency)) :
    (!snapshot || snapshot.amount !== w.amount || snapshot.currency !== w.currency || !snapshot.recordedAt ||
    !Number.isFinite(snapshot.rate) || snapshot.rate <= 0 || !Number.isFinite(snapshot.baseAmount) ||
    snapshot.baseAmount <= 0 || !setting || snapshot.baseCurrency !== setting.baseCurrency ||
    roundMoney(Number(w.financialFeeSnapshot?.walletDebit ?? w.amount) / snapshot.rate) !== snapshot.baseAmount)) {
    await Retrait.updateOne({ _id: w._id, status: { $in: ["PENDING", "ACCEPTED"] } }, {
      $set: { "reconciliation.reviewRequired": true, "reconciliation.reviewReason": "FINANCIAL_REVIEW_REQUIRED" } });
    return 200;
  }
  const now = new Date();
  const identity = w.payoutId ? { payoutId: w.payoutId } : { payoutId: { $in: [null, ""] } };
  const fields: Record<string, any> = { status: target, payoutId: p.payoutId, payoutInitiationState: "accepted",
    "reconciliation.reviewRequired": false, "reconciliation.lastCheckResult": p.status };
  if (p.resolution === "provider_final") {
    fields["reconciliation.lastVerifiedAt"] = p.verifiedAt || now;
    fields["reconciliation.gatewayStatus"] = p.status;
  }
  if (typeof p.providerTransactionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(p.providerTransactionId))
    fields.providerTransactionId = p.providerTransactionId;
  if (target === "COMPLETED") fields.validatedAt = now;
  else { fields.rejectedAt = now; fields.rejectReason = "Retrait définitivement échoué."; }
  if (w.soldeWalletAvant !== undefined) {
    const remaining = w.soldeWalletAvant - Number(w.financialFeeSnapshot?.walletDebit ?? w.amount);
    fields.soldeWalletApres = target === "COMPLETED"
      ? (w.financialFeeSnapshot ? roundMoney(remaining) : remaining) : w.soldeWalletAvant;
  }
  if (w.type === "vendeur" && w.vendeurId) fields.businessNotification = { state: "pending", nextAt: now, attempts: 0 };
  const updated = await Retrait.findOneAndUpdate({ _id: w._id, status: { $in: ["PENDING", "ACCEPTED"] },
    "reconciliation.reviewReason": legacySnapshotReason ? reason : { $exists: false }, ...identity },
    { $set: fields, ...(legacySnapshotReason ? { $unset: { "reconciliation.reviewReason": "" } } : {}) }, { returnDocument: "after",
      writeConcern: { w: "majority", j: true } });
  if (updated) return 200;
  const latest = await Retrait.findById(w._id);
  return latest?.status === target && latest.payoutId === p.payoutId ? 200 : 409;
}

