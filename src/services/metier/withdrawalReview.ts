import { randomUUID } from "crypto";
import Retrait from "../../models/Retrait";
import { cabupayPayoutService } from "../providers/cabupayPayoutService";
import { applyVerifiedWithdrawal } from "./withdrawalFinalization";

const configuredCooldown = Number(process.env.WITHDRAWAL_REVIEW_COOLDOWN_SECONDS || 30);
const cooldown = Number.isFinite(configuredCooldown) && configuredCooldown >= 5 && configuredCooldown <= 3600 ? configuredCooldown : 30;
const uuid = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v);

// GET only. The same lease covers reference recovery, manual checks and scheduled checks.
export async function checkWithdrawal(id: string) {
  const now = new Date(), token = randomUUID();
  const claimed = await Retrait.findOneAndUpdate({ _id: id, status: { $in: ["PENDING", "ACCEPTED"] },
    $and: [
      { $or: [{ payoutId: { $type: "string", $ne: "" } }, { payoutInitiationState: { $in: ["starting", "unknown", "accepted"] } }] },
      { $or: [{ "reconciliation.leaseUntil": { $exists: false } }, { "reconciliation.leaseUntil": { $lte: now } }] },
      { $or: [{ "reconciliation.lastCheckedAt": { $exists: false } }, { "reconciliation.lastCheckedAt": { $lte: new Date(now.getTime() - cooldown * 1000) } }] }
    ] }, { $set: { "reconciliation.leaseUntil": new Date(now.getTime() + 30000), "reconciliation.leaseToken": token,
      "reconciliation.lastCheckedAt": now, "reconciliation.lastCheckResult": "IN_PROGRESS" },
      $inc: { "reconciliation.attempts": 1 },
      $push: { "reconciliation.history": { $each: [{ at: now, result: "STARTED" }], $slice: -60 } } }, { returnDocument: "after" });
  if (!claimed) return null;
  // Preserve the first observation across restarts.
  let result = "CONSULTATION_ERROR";
  const first = claimed.reconciliation?.firstUncertainAt || claimed.payoutInitiationAt || now;
  try {
    if (!claimed.reconciliation?.firstUncertainAt) await Retrait.updateOne({ _id: id, "reconciliation.leaseToken": token,
      "reconciliation.firstUncertainAt": { $exists: false } }, { $set: { "reconciliation.firstUncertainAt": first } });
    const reference = claimed.payoutId || String(claimed._id);
    const response = await cabupayPayoutService.getPayout(reference, true);
    const data = response?.data, verification = data?.verification;
    if (response?.success !== true || !data) result = "UNVERIFIED_RESPONSE";
    else if (!uuid(data.payoutId) || data.clientReference !== String(claimed._id) ||
      claimed.payoutId && claimed.payoutId !== data.payoutId || typeof data.amount !== "string" ||
      !/^\d{1,18}(?:\.\d{1,4})?$/.test(data.amount) || Number(data.amount) !== claimed.amount || data.currency !== claimed.currency) {
      result = "IDENTITY_OR_AMOUNT_MISMATCH";
      await flagWithdrawalReview(id, result);
    } else {
      if (!claimed.payoutId) await Retrait.updateOne({ _id: id, "reconciliation.leaseToken": token,
        status: { $in: ["PENDING", "ACCEPTED"] }, payoutId: { $in: [null, ""] } }, { $set: { payoutId: data.payoutId } });
      if (data.status === "REJECTED" && data.resolution === "initiation_rejected" &&
        verification?.financialStatus === "REJECTED" && verification.source === "initiation" && !verification.reviewRequired) {
        const code = await applyVerifiedWithdrawal({ clientReference: String(claimed._id), payoutId: data.payoutId,
          amount: data.amount, currency: data.currency, status: "FAILED", resolution: "initiation_rejected" });
        result = code === 200 ? "FAILED" : "FINALIZATION_REVIEW";
      } else if (!verification || verification.reviewRequired || verification.refreshResult !== "VERIFIED" ||
        !Number.isFinite(Date.parse(verification.lastVerifiedAt)) ||
        Math.abs(Date.now() - Date.parse(verification.lastVerifiedAt)) > 600000 ||
        !["pawapay_query", "pawapay_query_after_callback"].includes(verification.verificationSource) ||
        verification.financialStatus !== data.status) {
        result = verification?.reviewRequired ? "GATEWAY_REVIEW" : "UNVERIFIED_RESPONSE";
        if (verification?.reviewRequired) await flagWithdrawalReview(id, result);
      } else if (["COMPLETED", "FAILED"].includes(data.status) && data.resolution === "provider_final") {
        await Retrait.updateOne({ _id: id, "reconciliation.leaseToken": token }, { $set: {
          "reconciliation.lastVerifiedAt": new Date(verification.lastVerifiedAt), "reconciliation.gatewayStatus": data.status } });
        const code = await applyVerifiedWithdrawal({ clientReference: String(claimed._id), payoutId: data.payoutId,
          amount: data.amount, currency: data.currency, status: data.status, resolution: "provider_final",
          providerTransactionId: data.providerTransactionId, verifiedAt: new Date(verification.lastVerifiedAt) });
        result = code === 200 ? data.status : "FINALIZATION_REVIEW";
      } else {
        result = ["PENDING", "ACCEPTED", "PROCESSING", "ENQUEUED", "IN_RECONCILIATION"].includes(data.status)
          ? data.status : "UNVERIFIED_RESPONSE";
        if (result !== "UNVERIFIED_RESPONSE") await Retrait.updateOne({ _id: id, "reconciliation.leaseToken": token }, {
          $set: { "reconciliation.lastVerifiedAt": new Date(verification.lastVerifiedAt), "reconciliation.gatewayStatus": data.status } });
      }
    }
  } catch { result = "CONSULTATION_ERROR"; }
  const attempts = claimed.reconciliation?.attempts || 1;
  const aged = now.getTime() - first.getTime() >= 86400000;
  const delay = Math.min(3600000, Math.max(cooldown * 1000, 60000 * 2 ** Math.min(attempts - 1, 6)));
  await Retrait.updateOne({ _id: id, "reconciliation.leaseToken": token }, { $set: {
    "reconciliation.lastCheckResult": result, "reconciliation.nextCheckAt": new Date(Date.now() + delay),
    ...(aged && !["COMPLETED", "FAILED"].includes(result) ? { "reconciliation.reviewRequired": true } : {}) },
    $unset: { "reconciliation.leaseUntil": "", "reconciliation.leaseToken": "" },
    $push: { "reconciliation.history": { $each: [{ at: new Date(), result }], $slice: -60 } } });
  return Retrait.findById(id);
}

export async function flagWithdrawalReview(id: string, reason: string, status?: string) {
  await Retrait.updateOne({ _id: id }, { $set: {
    "reconciliation.reviewRequired": true, "reconciliation.reviewReason": reason,
    ...(status ? { "reconciliation.lastNotificationStatus": status } : {}) } });
}

export async function syncNextWithdrawal() {
  const now = new Date();
  const due = await Retrait.findOne({ status: { $in: ["PENDING", "ACCEPTED"] },
    "reconciliation.reviewReason": { $exists: false }, "reconciliation.reviewRequired": { $ne: true },
    payoutInitiationState: { $in: ["starting", "unknown", "accepted"] }, financialSnapshot: { $exists: true, $ne: null },
    $and: [{ $or: [{ type: "cabunet" }, { type: "vendeur", vendeurId: { $type: "objectId" } }] },
      { $or: [{ "reconciliation.nextCheckAt": { $exists: false } }, { "reconciliation.nextCheckAt": { $lte: now } }] },
      { $or: [{ "reconciliation.leaseUntil": { $exists: false } }, { "reconciliation.leaseUntil": { $lte: now } }] },
      { $or: [{ "reconciliation.lastCheckedAt": { $exists: false } }, { "reconciliation.lastCheckedAt": { $lte: new Date(now.getTime() - cooldown * 1000) } }] }]
  }).sort({ "reconciliation.nextCheckAt": 1, createdAt: 1 }).select("_id").lean();
  if (!due) return false;
  await checkWithdrawal(String(due._id));
  return true;
}

