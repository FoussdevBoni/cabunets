import mongoose from "mongoose";
import { FinancialRefund } from "../models/FinancialRefund";
import { RefundOperation } from "../models/RefundOperation";
import Retrait from "../models/Retrait";
import { CabupayInbox } from "../services/metier/cabupayInbox";
import { CabupayFeeEvent } from "../services/metier/cabupayFeeEvidence";

function threshold(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1000)
    throw new Error("Configuration invalide : " + name);
  return Number(value);
}

export function workerState(record: any, now: number, staleMs: number) {
  if (!record?.lastAttemptAt) return "unknown";
  const at = new Date(record.lastAttemptAt).getTime();
  if (!Number.isFinite(at) || at > now || now - at > staleMs) return "stale";
  return record.result === "ok" ? "healthy" : "degraded";
}

// Read-only, bounded queries. No provider requests or financial operations.
export async function operationalSnapshot() {
  const now = Date.now(), staleMs = threshold("OPS_WORKER_STALE_MS", 90000);
  const ageMs = threshold("OPS_UNCERTAIN_AGE_MS", 900000);
  const cutoff = new Date(now - ageMs);
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) throw new Error("Database unavailable.");
  const [heartbeats, uncertainRefunds, uncertainSeries, uncertainWithdrawals, inboxPending, feePending,
    inboxReview, feeReview] = await Promise.all([
    db.collection("worker_health").find({}, { projection: { _id: 1, result: 1, lastAttemptAt: 1 }, maxTimeMS: 3000 }).limit(100).toArray(),
    FinancialRefund.countDocuments({ state: "UNKNOWN", updatedAt: { $lt: cutoff } }).maxTimeMS(3000),
    RefundOperation.countDocuments({ state: "UNKNOWN", updatedAt: { $lt: cutoff } }).maxTimeMS(3000),
    Retrait.countDocuments({ payoutInitiationState: "unknown", updatedAt: { $lt: cutoff } }).maxTimeMS(3000),
    CabupayInbox.countDocuments({ state: "pending" }).maxTimeMS(3000),
    CabupayFeeEvent.countDocuments({ state: "pending" }).maxTimeMS(3000),
    CabupayInbox.countDocuments({ state: "review" }).maxTimeMS(3000),
    CabupayFeeEvent.countDocuments({ state: "review" }).maxTimeMS(3000),
  ]);
  const expected = ["cabupay_inbox", "withdrawal_sync"];
  const workers = expected.map(name => ({ name, state: workerState(heartbeats.find(h => String(h._id) === name), now, staleMs) }));
  const alerts = [
    ...workers.filter(w => w.state !== "healthy").map(w => "WORKER_" + w.name + "_" + w.state),
    ...((uncertainRefunds + uncertainSeries + uncertainWithdrawals) ? ["AGED_FINANCIAL_UNCERTAINTY"] : []),
    ...((inboxPending + feePending) ? ["PENDING_EVENTS"] : []),
    ...((inboxReview + feeReview) ? ["EVENT_REVIEW"] : []),
  ];
  return { observedAt: new Date(now), thresholds: { staleMs, ageMs }, workers, alerts,
    counts: { uncertainRefunds, uncertainSeries, uncertainWithdrawals, inboxPending, feePending, inboxReview, feeReview },
    external: { backup: "unverified", storageCapacity: "unverified", cabupay: "unverified" } };
}
