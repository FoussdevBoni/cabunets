import { managedInterval } from "../../operations/infrastructure";
import mongoose, { Schema } from "mongoose";
import { createHash, randomUUID } from "crypto";
import { Order } from "../../models/Order";
import Retrait from "../../models/Retrait";
import { EventKind } from "./cabupayInbox";

const schema = new Schema({
  _id: String, kind: String, transactionId: String, reference: String, digest: String,
  payload: Schema.Types.Mixed, state: String, reason: String, receivedAt: Date, nextAt: Date,
  lease: String, leaseUntil: Date, attempts: { type: Number, default: 0 },
}, { versionKey: false });
schema.index({ state: 1, nextAt: 1, leaseUntil: 1 });
schema.index({ kind: 1, transactionId: 1 });
export const CabupayFeeEvent = mongoose.models.CabupayFeeEvent || mongoose.model("CabupayFeeEvent", schema);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const matches = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);
const amount = (v: unknown, signed = false): string => {
  if (typeof v !== "string" || !(signed ? /^-?\d{1,18}(?:\.\d{1,4})?$/ : /^\d{1,18}(?:\.\d{1,4})?$/).test(v))
    throw new Error("INVALID_EVENT");
  const neg = v.startsWith("-"), [w, f = ""] = v.replace(/^-/, "").split(".");
  const n = w.replace(/^0+(?=\d)/, "") + (f.replace(/0+$/, "") ? "." + f.replace(/0+$/, "") : "");
  return neg && n !== "0" ? "-" + n : n;
};
const units = (v: string) => {
  const neg = v.startsWith("-"), [w, f = ""] = v.replace(/^-/, "").split(".");
  const n = BigInt(w) * 10000n + BigInt(f.padEnd(4, "0"));
  return neg ? -n : n;
};
const currency = (v: unknown): string => {
  if (!matches(v, /^[A-Z]{3}$/)) throw new Error("INVALID_EVENT");
  return v as string;
};
const ref = (v: unknown): string => {
  if (!matches(v, /^[A-Za-z0-9_.:/-]{1,120}$/)) throw new Error("INVALID_EVENT");
  return v as string;
};
export async function storeFeeEvent(kind: EventKind, input: any) {
  const field = kind === "deposit" ? "depositId" : "payoutId";
  if (!input || input.eventType !== "financial_fees.updated" || input.operation !== kind ||
    input.applicationId !== (process.env.CABUPAY_APP_ID || "CABUNETS") ||
    !matches(input.eventId, /^[a-f0-9]{64}$/) || !matches(input.clientReference, /^[a-f0-9]{24}$/i) ||
    !matches(input[field], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i) ||
    !(input.level === "confirmed" && input.source === "reviewed_statement" || input.level === "estimated" && input.source === "reviewed_tariff") ||
    !matches(input.documentHash, /^[a-f0-9]{64}$/) || !matches(input.periodStart, /^\d{4}-\d{2}-\d{2}$/) ||
    !matches(input.periodEnd, /^\d{4}-\d{2}-\d{2}$/) || !matches(input.observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/) ||
    !Number.isFinite(Date.parse(input.observedAt)) || typeof input.conditions !== "string" || input.conditions.length > 500 ||
    !Array.isArray(input.totals) || !input.totals.length || input.totals.length > 8 ||
    !Array.isArray(input.components) || input.components.length > 32 || typeof input.componentsComplete !== "boolean")
    throw new Error("INVALID_EVENT");
  const days = (Date.parse(input.periodEnd) - Date.parse(input.periodStart)) / 86400000 + 1;
  if (!(days >= 1 && days <= 31) || !matches(input.wallet?.country, /^[A-Z]{3}$/) ||
    currency(input.wallet?.currency) !== currency(input.principalCurrency) ||
    !matches(input.wallet?.provider, /^(?:[A-Z0-9_]{1,80})?$/)) throw new Error("INVALID_EVENT");
  const totals = input.totals.map((t: any) => ({ currency: currency(t.currency), amount: amount(t.amount, true) }));
  if (new Set(totals.map((t: any) => t.currency)).size !== totals.length) throw new Error("INVALID_EVENT");
  const components = input.components.map((c: any) => {
    if (!["pawapay", "operator", "tax", "other", "adjustment"].includes(c.category)) throw new Error("INVALID_EVENT");
    return { category: c.category, currency: currency(c.currency), amount: amount(c.amount, c.category === "adjustment") };
  });
  if (input.componentsComplete && (components.some((c: any) => !totals.some((t: any) => t.currency === c.currency)) ||
    totals.some((t: any) => components.filter((c: any) => c.currency === t.currency).reduce((s: bigint, c: any) => s + units(c.amount), 0n) !== units(t.amount))))
    throw new Error("INVALID_EVENT");
  const financialAmounts: Record<string, any> = {};
  if (input.financialAmounts !== undefined) {
    if (!input.financialAmounts || typeof input.financialAmounts !== "object" || Array.isArray(input.financialAmounts)) throw new Error("INVALID_EVENT");
    for (const [k, v] of Object.entries(input.financialAmounts) as [string, any][]) {
      if (!["payerPaid", "beneficiaryReceived", "walletCredit", "walletDebit"].includes(k) || !v) throw new Error("INVALID_EVENT");
      financialAmounts[k] = { amount: amount(v.amount), currency: currency(v.currency) };
    }
  }
  const payload = { eventType: input.eventType, eventId: input.eventId, applicationId: input.applicationId,
    operation: kind, clientReference: input.clientReference, [field]: input[field], principal: amount(input.principal),
    principalCurrency: currency(input.principalCurrency), wallet: { country: input.wallet.country, currency: input.wallet.currency, provider: input.wallet.provider },
    level: input.level, source: input.source, sourceRef: ref(input.sourceRef), documentHash: input.documentHash,
    lineRef: ref(input.lineRef), periodStart: input.periodStart, periodEnd: input.periodEnd, observedAt: input.observedAt,
    conditions: input.conditions, totals, components, componentsComplete: input.componentsComplete, financialAmounts,
    ...(input.supersedes ? { supersedes: ref(input.supersedes) } : {}) };
  const digest = sha(JSON.stringify(payload)), id = input.eventId;
  try {
    await CabupayFeeEvent.updateOne({ _id: id }, { $setOnInsert: { kind, transactionId: input[field], reference: input.clientReference,
      digest, payload, state: "pending", receivedAt: new Date(), nextAt: new Date() } },
      { upsert: true, writeConcern: { w: "majority", j: true } });
  } catch (e: any) { if (e.code !== 11000) throw e; }
  const saved: any = await CabupayFeeEvent.findById(id).lean();
  if (!saved || saved.digest !== digest) {
    if (saved) await CabupayFeeEvent.updateOne({ _id: id }, { $set: { state: "review", reason: "CONTENT_CONFLICT" } });
    throw new Error("EVENT_CONFLICT");
  }
  return id;
}
export async function processNextFeeEvent() {
  const lease = randomUUID(), now = new Date();
  const item: any = await CabupayFeeEvent.findOneAndUpdate({ state: "pending", nextAt: { $lte: now },
    $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
    { $set: { lease, leaseUntil: new Date(Date.now() + 30000) }, $inc: { attempts: 1 } }, { returnDocument: "after" });
  if (!item) return false;
  let state = "pending", reason = "WAITING_FOR_TRANSACTION";
  try {
    const record: any = item.kind === "deposit" ? await Order.findById(item.reference).lean() : await Retrait.findById(item.reference).lean();
    const field = item.kind === "deposit" ? "depositId" : "payoutId";
    if (record && record[field]) {
      let principal = "";
      try { principal = amount(String(item.kind === "deposit" ? record.financialFeeSnapshot?.customerTotal ?? record.price : record.amount)); } catch { /* review */ }
      if (record[field] !== item.transactionId || principal !== item.payload.principal || record.currency !== item.payload.principalCurrency) {
        state = "review"; reason = "IDENTITY_OR_AMOUNT_MISMATCH";
      } else if (["COMPLETED", "DELIVERED", "FAILED", "REJECTED", "CANCELLED", "REFUNDED"].includes(record.status)) {
        state = "completed"; reason = "EVIDENCE_RECORDED";
      }
    }
  } catch { reason = "LOOKUP_UNAVAILABLE"; }
  if (state === "pending" && item.attempts >= 20) { state = "review"; reason = "RETRY_EXHAUSTED"; }
  await CabupayFeeEvent.updateOne({ _id: item._id, lease, state: "pending" }, {
    $set: { state, reason, nextAt: new Date(Date.now() + Math.min(3600000, 5000 * 2 ** Math.min(item.attempts, 10))) },
    $unset: { lease: "", leaseUntil: "" },
  }, { writeConcern: { w: "majority", j: true } });
  return true;
}
export function feeEvidenceStatus(events: any[]) {
  if (events.some(e => e.state === "review")) return { level: "conflict", current: null };
  const completed = events.filter(e => e.state === "completed");
  const confirmed = completed.filter(e => e.payload.level === "confirmed");
  const superseded = new Set(confirmed.map(e => e.payload.supersedes).filter(Boolean));
  const leaves = confirmed.filter(e => !superseded.has(e._id));
  const estimates = completed.filter(e => e.payload.level === "estimated");
  const values = new Set(estimates.map(e => JSON.stringify([...e.payload.totals].sort((a, b) => a.currency.localeCompare(b.currency)))));
  if (leaves.length > 1 || (!leaves.length && values.size > 1)) return { level: "conflict", current: null };
  const current = leaves[0] || estimates[estimates.length - 1] || null;
  return { level: current?.payload.level || "unknown", current: current?.payload || null };
}
export function startFeeInboxWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { for (let i = 0; i < 20 && await processNextFeeEvent(); i++) { /* bounded */ } }
    catch { console.warn("[Cabupay fees] Traitement temporairement indisponible."); }
    finally { running = false; }
  };
  managedInterval(tick, 5000, true);
  
}

