import { managedInterval } from "../../operations/infrastructure";
import Retrait from "../../models/Retrait";
import { syncNextWithdrawal } from "./withdrawalReview";
import { deliverNextWithdrawalNotice } from "./withdrawalNotification";

export function startWithdrawalWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    let result = "ok";
    try {
      // One status check per tick per instance; the per-record lease coordinates instances.
      await syncNextWithdrawal();
      for (let i = 0; i < 10 && await deliverNextWithdrawalNotice(); i++) { /* bounded */ }
    } catch { result = "failed"; }
    finally {
      try {
        await Retrait.db.collection("worker_health").updateOne({ _id: "withdrawal_sync" } as any,
          { $set: { lastAttemptAt: new Date(), result, ...(result === "ok" ? { lastSuccessAt: new Date() } : {}) } },
          { upsert: true });
      } catch { /* Monitoring can detect a missing heartbeat. */ }
      running = false;
    }
  };
  managedInterval(tick, 30000, true);
  
}

// Read-only diagnostics. Ownership at Cabupay is established only by an authenticated lookup.
export async function withdrawalDiagnostics(after?: string) {
  const rows = await Retrait.find(after ? { _id: { $gt: after } } : {})
    .select("type vendeurId amount currency status payoutId payoutInitiationState financialSnapshot reconciliation businessNotification createdAt")
    .sort({ _id: 1 }).limit(201).lean();
  const now = Date.now();
  const cases = rows.slice(0, 200).map((w: any) => {
    const reasons: string[] = [];
    if (w.type === "vendeur" && !w.vendeurId) reasons.push("SELLER_MISSING");
    if (!w.financialSnapshot) reasons.push("SNAPSHOT_MISSING");
    if (!w.payoutId && (w.payoutInitiationState || w.status === "ACCEPTED")) reasons.push("EXTERNAL_REFERENCE_MISSING");
    if (w.reconciliation?.reviewRequired) reasons.push(w.reconciliation.reviewReason || "REVIEW_REQUIRED");
    if (w.businessNotification?.state === "review") reasons.push("NOTIFICATION_REVIEW");
    const pending = w.status === "PENDING" && !w.payoutInitiationState && !w.payoutId;
    const active = !pending && ["PENDING", "ACCEPTED"].includes(w.status);
    if (active && now - new Date(w.createdAt).getTime() >= 86400000) reasons.push("AGED_UNCERTAIN");
    return { id: String(w._id), type: w.type, amount: w.amount, currency: w.currency, status: w.status,
      payoutId: w.payoutId || null, initiationState: w.payoutInitiationState || null,
      reservedBaseAmount: active || w.status === "COMPLETED" ? w.financialSnapshot?.baseAmount ?? null : null,
      baseCurrency: w.financialSnapshot?.baseCurrency || null, rate: w.financialSnapshot?.rate ?? null,
      createdAt: w.createdAt, lastAttemptAt: w.reconciliation?.lastCheckedAt || null,
      lastVerifiedAt: w.reconciliation?.lastVerifiedAt || null, gatewayStatus: w.reconciliation?.gatewayStatus || null,
      lastAttemptResult: w.reconciliation?.lastCheckResult || null, nextCheckAt: w.reconciliation?.nextCheckAt || null,
      notificationState: w.businessNotification?.state || null, reasons, awaitingApproval: pending,
      ownershipVerification: "REQUIRES_GATEWAY_EVIDENCE" };
  });
  return { cases, next: rows.length > 200 ? String(rows[199]._id) : null };
}

