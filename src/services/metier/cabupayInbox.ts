import { managedInterval } from "../../operations/infrastructure";
import mongoose, { Schema } from "mongoose";
import { createHash, randomUUID } from "crypto";

const schema = new Schema({
  _id: String, kind: String, digest: String, payload: Schema.Types.Mixed,
  state: { type: String, default: "pending" }, receivedAt: Date, nextAttemptAt: Date,
  lease: String, leaseUntil: Date, attempts: { type: Number, default: 0 },
  lastAttemptAt: Date,
  history: { type: [Schema.Types.Mixed], default: undefined }, reason: String,
}, { versionKey: false });
schema.index({ state: 1, nextAttemptAt: 1, leaseUntil: 1 });
export const CabupayInbox = mongoose.models.CabupayInbox || mongoose.model("CabupayInbox", schema);
export type EventKind = "deposit" | "payout";
function sameAmount(a: unknown, b: unknown) {
  const normalize = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,4})?$/.test(value)) return null;
    const [whole, fraction = ""] = value.split(".");
    return whole.replace(/^0+(?=\d)/, "") + "." + fraction.replace(/0+$/, "");
  };
  const value = normalize(a);
  return value !== null && value === normalize(b);
}

export async function storeEvent(kind: EventKind, input: any) {
  const field = kind === "deposit" ? "depositId" : "payoutId";
  if (!input || typeof input.clientReference !== "string" || typeof input[field] !== "string" ||
    !["COMPLETED", "FAILED"].includes(input.status) || typeof input.amount !== "string" ||
    !/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/.test(input.amount) || !/[1-9]/.test(input.amount) ||
    typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency)) throw new Error("INVALID_EVENT");
  const id = typeof input.eventId === "string" ? input.eventId :
    createHash("sha256").update(JSON.stringify(["legacy", kind, input.clientReference, input[field], input.status, input.amount, input.currency])).digest("hex");
  const expectedId = createHash("sha256").update(`cabupay:${kind}:${input[field]}:final`).digest("hex");
  if ((input.eventId && id !== expectedId) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.clientReference) ||
    (input.eventId ? !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input[field]) : !/^[A-Za-z0-9_-]{1,128}$/.test(input[field])))
    throw new Error("INVALID_EVENT");
  const payload: any = { eventId: id, clientReference: input.clientReference, [field]: input[field],
    status: input.status, amount: input.amount, currency: input.currency };
  for (const key of ["applicationId", "operation", "resolution", "providerStatus", "providerTransactionId", "failureReason"])
    if (typeof input[key] === "string") payload[key] = input[key].slice(0, 500);
  if (payload.operation && payload.operation !== kind) throw new Error("INVALID_EVENT");
  if (payload.applicationId && payload.applicationId !== (process.env.CABUPAY_APP_ID || "CABUNETS"))
    throw new Error("INVALID_EVENT");
  if (input.eventId && payload.resolution === "provider_final" &&
    (input.amountSource !== "pawapay_status_matched" || !sameAmount(input.providerAmount, input.amount) || input.providerCurrency !== input.currency))
    throw new Error("INVALID_EVENT");
  if (input.eventId && payload.resolution === "initiation_rejected" && input.amountSource !== "local_request")
    throw new Error("INVALID_EVENT");
  if (input.eventId) {
    payload.amountSource = input.amountSource;
    if (typeof input.providerAmount === "string") payload.providerAmount = input.providerAmount.slice(0, 32);
    if (typeof input.providerCurrency === "string") payload.providerCurrency = input.providerCurrency.slice(0, 3);
  }
  if ((input.eventId && (!payload.applicationId || payload.operation !== kind)) ||
    !(payload.resolution === "provider_final" && payload.providerStatus === payload.status ||
      payload.resolution === "initiation_rejected" && payload.status === "FAILED" && payload.providerStatus === "REJECTED"))
    throw new Error("INVALID_EVENT");
  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  try {
    await CabupayInbox.updateOne({ _id: id }, { $setOnInsert: { kind, digest, payload, state: "pending",
      receivedAt: new Date(), nextAttemptAt: new Date() } }, { upsert: true, writeConcern: { w: "majority", j: true } });
  } catch (e: any) { if (e?.code !== 11000) throw e; }
  const event: any = await CabupayInbox.findById(id).lean();
  if (!event || event.digest !== digest || event.kind !== kind) {
    if (event) await CabupayInbox.updateOne({ _id: id }, { $set: { reason: "EVENT_CONTENT_CONFLICT", state: "review" },
      $push: { history: { $each: [{ at: new Date(), result: "CONTENT_CONFLICT", digest }], $slice: -30 } } });
    throw new Error("EVENT_CONFLICT");
  }
  return id;
}

export async function claimEvent(id?: string) {
  const now = new Date(), lease = randomUUID();
  return CabupayInbox.findOneAndUpdate({ ...(id ? { _id: id } : {}), state: "pending",
    nextAttemptAt: { $lte: now }, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
  { $set: { lease, leaseUntil: new Date(now.getTime() + 120000), lastAttemptAt: now }, $inc: { attempts: 1 } },
  { returnDocument: "after", sort: { receivedAt: 1 } });
}
export async function finishEvent(event: any, status: number) {
  const now = new Date(), success = status >= 200 && status < 300;
  const review = !success && (status === 400 || status === 409 || event.attempts >= 20);
  const delay = Math.min(3600000, 5000 * 2 ** Math.min(event.attempts - 1, 10));
  await CabupayInbox.updateOne({ _id: event._id, lease: event.lease, state: "pending" }, {
    $set: { state: success ? "completed" : review ? "review" : "pending",
      reason: success ? "PROCESSED" : review ? "INVESTIGATION_REQUIRED" : "RETRY",
      nextAttemptAt: new Date(now.getTime() + delay) },
    $push: { history: { $each: [{ at: now, result: status }], $slice: -30 } },
    $unset: { lease: "", leaseUntil: "" },
  }, { writeConcern: { w: "majority", j: true } });
}
export async function processNextCabupayEvent() {
  const event: any = await claimEvent();
  if (!event) return false;
  let status = 503;
  try {
    const handler = event.kind === "deposit"
      ? (await import("../../controllers/utilitaires/cabupayPaymentController")).handleCabupayWebhook
      : (await import("../../controllers/metier/retraitController")).handlePayoutWebhook;
    const response: any = { status(n: number) { status = n; return this; }, json() { return this; } };
    await handler({ body: event.payload } as any, response);
  } catch { status = 503; }
  await finishEvent(event, status);
  return true;
}
export function startCabupayInboxWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    let result = "ok";
    try { for (let i = 0; i < 20 && await processNextCabupayEvent(); i++) { /* bounded */ } }
    catch { result = "failed"; console.warn("[Cabupay inbox] Traitement indisponible."); }
    finally {
      try {
        await mongoose.connection.collection("worker_health").updateOne({ _id: "cabupay_inbox" as any },
          { $set: { lastAttemptAt: new Date(), result, ...(result === "ok" ? { lastSuccessAt: new Date() } : {}) },
            ...(result === "failed" ? { $inc: { failures: 1 } } : {}) }, { upsert: true });
      } catch { /* External monitoring should detect missing heartbeats. */ }
      running = false;
    }
  };
  managedInterval(tick, 5000, true);
  
}
