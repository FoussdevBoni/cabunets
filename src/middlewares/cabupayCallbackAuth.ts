import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { CabupayInbox, claimEvent, finishEvent, storeEvent } from "../services/metier/cabupayInbox";
import { storeFeeEvent } from "../services/metier/cabupayFeeEvidence";
import { FinancialRefund } from "../models/FinancialRefund";
import { RefundOperation } from "../models/RefundOperation";

const receiptSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  state: { type: String, required: true },
  lease: String,
  leaseUntil: Date,
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
}, { versionKey: false });
const Receipt = mongoose.models.CabupayCallbackReceipt ||
  mongoose.model("CabupayCallbackReceipt", receiptSchema);

export function verifyCabupaySignature(
  method: string, path: string, body: Buffer, timestamp: string,
  nonce: string, signature: string, secret: string, now = Date.now(),
): boolean {
  if (secret.length < 32 || !/^\d{10}$/.test(timestamp) ||
      Math.abs(now / 1000 - Number(timestamp)) > 300 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(nonce) ||
      !/^v1=[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret)
    .update(method + "\n" + path + "\n" + timestamp + "\n" + nonce + "\n")
    .update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
}

export async function cabupayCallbackAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const raw = (req as Request & { rawCabupayBody?: Buffer }).rawCabupayBody;
  const timestamp = req.get("x-cabupay-timestamp") || "";
  const nonce = req.get("x-cabupay-nonce") || "";
  const signature = req.get("x-cabupay-signature") || "";
  if (!raw || !verifyCabupaySignature(req.method, req.originalUrl, raw, timestamp,
    nonce, signature, process.env.CABUPAY_WEBHOOK_SECRET || "")) {
    res.status(401).json({ success: false, error: "Notification non authentifiée." });
    return;
  }
  const kind = req.originalUrl.startsWith("/api/payments/") ? "deposit" : "payout";
  let event: any;
  try {
    // A nonce is single-use. A legitimate retry has a new nonce and the same eventId.
    await Receipt.create({ _id: nonce, state: "authenticated", expiresAt: new Date(Date.now() + 86400000) });
    if (req.originalUrl.split("?")[0] === "/api/refunds/cabupay-callback") {
      const b = req.body;
      if (b?.operation !== "refund" || b.applicationId !== (process.env.CABUPAY_APP_ID || "CABUNETS") ||
          !/^[a-f0-9]{24}$/i.test(b.clientReference || "") || !/^[a-f0-9-]{36}$/i.test(b.refundId || ""))
        { res.sendStatus(400); return; }
      const result = b.seriesReference ? await RefundOperation.updateOne({ _id: b.clientReference,
        dossierId: b.seriesReference, depositId: b.depositId,
        $or: [{ gatewayId: b.refundId }, { gatewayId: { $exists: false } }] },
        { $set: { nextCheckAt: new Date(), checkRequested: true } }, { writeConcern: { w: "majority", j: true } }) : await FinancialRefund.updateOne({ _id: b.clientReference, depositId: b.depositId,
        state: { $in: ["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW", "COMPLETED", "FAILED"] } },
      { $set: { nextCheckAt: new Date(), checkRequested: true } }, { writeConcern: { w: "majority", j: true } });
      res.sendStatus(result.matchedCount ? 202 : 404); return;
    }
    if (req.body?.eventType === "financial_fees.updated") {
      await storeFeeEvent(kind, req.body);
      res.status(200).json({ success: true, message: "Information financière reçue." });
      return;
    }
    const id = await storeEvent(kind, req.body);
    event = await claimEvent(id);
    if (!event) {
      const saved: any = await CabupayInbox.findById(id).lean();
      if (saved?.state === "completed") { res.status(200).json({ success: true, message: "Notification déjà traitée." }); return; }
      res.status(saved?.state === "review" ? 409 : 503).json({ success: false, message: "Notification en attente de traitement." });
      return;
    }
    req.body = event.payload;
  } catch (error: any) {
    const status = error?.code === 11000 || error?.message === "EVENT_CONFLICT" ? 409 :
      error?.message === "INVALID_EVENT" ? 400 : error?.message === "EVENT_CONFLICT" ? 409 : 503;
    res.status(status).json({ success: false, error: "Notification refusée ou temporairement indisponible." });
    return;
  }
  // Complete the receipt before returning a successful response.
  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    void (async () => {
      try {
        await finishEvent(event, res.statusCode);
        originalJson(body);
      } catch {
        res.statusCode = 503;
        originalJson({ success: false, error: "Notification temporairement indisponible." });
      }
    })();
    return res;
  }) as Response["json"];
  next();
}
