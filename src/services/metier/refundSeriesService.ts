import { assertFinancialInitiationsEnabled } from "../../operations/infrastructure";
import { managedInterval } from "../../operations/infrastructure";
import { ClientSession } from "mongoose";
import axios from "axios";
import { createHash } from "crypto";
import Notification from "../../models/Notification";
import { FinancialRefund } from "../../models/FinancialRefund";
import { RefundOperation } from "../../models/RefundOperation";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { Order } from "../../models/Order";
import { Commission } from "../../models/Commission";
import { Referral } from "../../models/Referral";
import { cabupayAuthHeaders, cabupayBaseUrl } from "../../utils/cabupayAuth";
import { ConflictError, NotFoundError, ValidationError } from "../../utils/errors";
import { withFinancialLocks } from "./withdrawalReservation";
import { availableForReservation } from "./withdrawalAccounting";
import { eligible, verifySeriesCapability } from "./financialRefundService";
import { initialFeeParts, refundFeePlan, refundFunding } from "./refundAllocation";
import { planRefundSeries, RefundSeriesEntry } from "./refundSeriesPlan";
import { decimal, units } from "./financialFeeEngine";
import { roundMoney } from "./orderFinancialValues";

const validId = (s: string) => /^[a-f0-9]{24}$/i.test(s);
const uuid = (s: unknown) => typeof s === "string" && /^[a-f0-9-]{36}$/i.test(s);
const entry = (state: string, actor: string, reason: string) => ({ state, actor, reason, at: new Date() });
const same = (a: unknown, b: unknown) => Number(a) === Number(b);

// Round each cumulative component once. The final operation receives the remaining cents.
function slice(value: number, before: bigint, after: bigint, total: bigint) {
  const cents = units(String(value), 2);
  const cumulative = (n: bigint) => (cents * n + total / 2n) / total;
  return Number(decimal(cumulative(after) - cumulative(before), 2));
}

async function noAffiliateDependency(order: any, session: ClientSession) {
  // A proportional referral correction has no approved ledger contract yet.
  const linked = await Commission.exists({ $or: [{ sourceType: "order", sourceId: String(order._id) },
    { qualifyingOrderId: order._id }] }).session(session);
  const referral = await Referral.exists({ $or: [
    { filleulId: order.clientId, type: "client" }, { filleulId: order.vendeurId, type: "vendeur" }
  ] }).session(session);
  if (linked || referral) throw new ConflictError("Parrainage lié à vérifier avant une série de remboursements.");
}

export async function approveSeriesOperation(dossierId: string, actor: string, input: any, preview = false) {
  if (!validId(dossierId) || (!preview && input?.confirmation !== "APPROUVER") ||
      typeof input.amount !== "string" || !/^\d{1,12}(?:\.\d{1,2})?$/.test(input.amount) ||
      (input.previousReference !== undefined && !validId(input.previousReference)))
    throw new ValidationError("Montant et confirmation explicite requis.");
  const initial: any = await FinancialRefund.findById(dossierId).lean();
  if (!initial?.series) throw new NotFoundError("Dossier de série introuvable.");
  const capability = await verifySeriesCapability(initial.policySnapshot);
  return withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const r: any = await FinancialRefund.findById(dossierId).session(session);
    if (!r?.series || !["REQUESTED", "REVIEWING", "COMPLETED", "FAILED"].includes(r.state) || r.reviewRequired)
      throw new ConflictError("Une opération est déjà engagée ou nécessite un examen.");
    const { order, policy, snap, allocation: original } = await eligible(r.orderId, session);
    if (String(policy._id) !== r.policyId || policy.seriesAllocation !== "proportional_paid" ||
        !same(original.paid, r.amount) || !same(snap.baseSellerNet, r.sellerBase) ||
        !same(snap.baseCommission, r.platformBase)) throw new ConflictError("Conditions du dossier modifiées.");
    await noAffiliateDependency(order, session);
    const precision = capability.precision[order.correspondent + ":" + r.currency];
    if (precision === undefined || (input.amount.split(".")[1] || "").replace(/0+$/, "").length > precision)
      throw new ConflictError("Précision opérateur non attestée.");
    const ops: any[] = await RefundOperation.find({ dossierId, state: { $ne: "CANCELLED" } }).sort({ createdAt: 1, _id: 1 }).session(session).lean();
    if (ops.some(o => o.active || (o.state === "FAILED" && !o.verifiedFinal)))
      throw new ConflictError("Une opération reste incertaine.");
    const last = ops[ops.length - 1];
    if ((last?.state === "FAILED" || input.previousReference) &&
        (!policy.seriesRetryReference || policy.seriesRetryReference !== capability.retryReference))
      throw new ConflictError("Nouvelle tentative non attestée.");
    if ((last?.state === "FAILED" && input.previousReference !== String(last._id)) ||
        (input.previousReference && (!last || last.state !== "FAILED" || String(last._id) !== input.previousReference ||
          !same(last.amount, input.amount)))) throw new ConflictError("Nouvelle tentative non autorisée.");
    const entries: RefundSeriesEntry[] = ops.map(o => ({ reference: String(o._id), amount: o.amount, state: o.state }));
    planRefundSeries({ currency: r.currency, paid: r.amount, requested: input.amount,
      sellerBase: String(r.sellerBase), platformBase: String(r.platformBase), entries });
    const total = units(r.amount, 2), before = ops.filter(o => o.state === "COMPLETED")
      .reduce((n, o) => n + units(o.amount, 2), 0n), after = before + units(input.amount, 2);
    const part = (n: number) => slice(n, before, after, total);
    const originalParts = initialFeeParts(original.feeBase, policy);
    const parts = { seller: part(originalParts.seller), platform: part(originalParts.platform) };
    const sellerBase = part(r.sellerBase), platformBase = part(r.platformBase);
    const retained = policy.commission === "retain_net" ? platformBase : 0;
    const fee = refundFeePlan(order, policy);
    const seller = await availableForReservation("vendeur:" + r.sellerId, session);
    const platform = await availableForReservation("cabunet", session);
    if (seller.setting.baseCurrency !== r.baseCurrency || seller.raw < 0 || platform.raw < 0)
      throw new ConflictError("Portefeuille à rapprocher.");
    const funding = refundFunding(roundMoney(sellerBase + retained + parts.seller + fee.sellerBase),
      roundMoney(platformBase - retained), roundMoney(parts.platform + fee.platformBase),
      seller.available, platform.available, policy.insufficientFunds);
    const allocation = { ...funding, sellerBase, platformBase, retainedCommission: retained, originalParts: parts,
      initialFee: part(original.initialFee), refundFee: fee, paidBefore: decimal(before, 2), paidAfter: decimal(after, 2) };
    if (preview) return { allocation, baseCurrency: r.baseCurrency, currency: r.currency,
      paid: r.amount, completed: decimal(before, 2), remaining: decimal(total - before, 2),
      sellerAvailable: seller.available, platformAvailable: platform.available };
    const [op] = await RefundOperation.create([{ dossierId, orderId: r.orderId, depositId: r.depositId,
      sellerId: r.sellerId, amount: decimal(units(input.amount, 2), 2), currency: r.currency, allocation,
      policyId: r.policyId, ...(input.previousReference ? { previousReference: input.previousReference } : {}),
      state: "APPROVED", active: true, approvedBy: actor, history: [entry("APPROVED", actor, "Fonds réservés.")] }], { session });
    r.activeOperationId = String(op._id); r.allocation = allocation; r.state = "APPROVED";
    await Order.updateOne({ _id: r.orderId }, { $set: { refundSeriesActive: true } }, { session });
    r.history.push(entry("APPROVED", actor, "Opération de série " + op._id));
    await r.save({ session }); return op;
  });
}

export async function cancelSeriesApproval(dossierId: string, actor: string, confirmation: string) {
  if (!validId(dossierId) || confirmation !== "ANNULER") throw new ValidationError("Confirmation requise.");
  const initial: any = await FinancialRefund.findById(dossierId).lean();
  if (!initial?.series) throw new NotFoundError("Dossier introuvable.");
  return withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const r: any = await FinancialRefund.findById(dossierId).session(session);
    const op: any = await RefundOperation.findOne({ _id: r?.activeOperationId, dossierId, state: "APPROVED", active: true }).session(session);
    if (!r || r.state !== "APPROVED" || !op) throw new ConflictError("Transmission déjà engagée ou absence d’approbation.");
    op.state = "CANCELLED"; op.active = false; op.history.push(entry("CANCELLED", actor, "Réservation annulée avant transmission."));
    const last: any = await RefundOperation.findOne({ dossierId, state: { $in: ["COMPLETED", "FAILED"] } })
      .sort({ createdAt: -1, _id: -1 }).session(session);
    r.state = last?.state || "REQUESTED"; r.activeOperationId = undefined;
    r.history.push(entry(r.state, actor, "Approbation annulée avant transmission."));
    if (!r.completedAmount) await Order.updateOne({ _id: r.orderId }, { $set: { refundSeriesActive: false } }, { session });
    await op.save({ session }); await r.save({ session }); return op;
  });
}

export async function executeSeriesOperation(dossierId: string, actor: string, confirmation: string) {
    assertFinancialInitiationsEnabled();
  if (!validId(dossierId) || confirmation !== "REMBOURSER") throw new ValidationError("Confirmation requise.");
  const callbackUrl = process.env.CABUPAY_REFUND_CALLBACK_URL;
  if (!callbackUrl?.startsWith("https://")) throw new ConflictError("Notification non configurée.");
  const initial: any = await FinancialRefund.findById(dossierId).lean();
  if (!initial?.series) throw new NotFoundError("Dossier introuvable.");
  await verifySeriesCapability(initial.policySnapshot);
  const op: any = await withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const r: any = await FinancialRefund.findById(dossierId).session(session);
    const current: any = await RefundOperation.findOne({ _id: r?.activeOperationId, dossierId, state: "APPROVED", active: true }).session(session);
    if (!r || r.state !== "APPROVED" || !current) throw new ConflictError("Opération non approuvée.");
    const { policy } = await eligible(r.orderId, session);
    if (String(policy._id) !== r.policyId) throw new ConflictError("Politique modifiée.");
    await noAffiliateDependency(await Order.findById(r.orderId).session(session), session);
    current.state = "SUBMITTING"; current.executedBy = actor; current.nextCheckAt = new Date(Date.now() + 60000);
    current.history.push(entry("SUBMITTING", actor, "Transmission autorisée."));
    r.state = "SUBMITTING"; await current.save({ session }); await r.save({ session }); return current;
  });
  try {
    const response = await axios.post(cabupayBaseUrl() + "/refunds/initiate", {
      depositId: op.depositId, clientReference: String(op._id), amount: op.amount, currency: op.currency,
      callbackUrl, capabilityReference: initial.policySnapshot.capabilityReference,
      estimatedFee: op.allocation.refundFee.amount, seriesReference: dossierId,
      seriesCapabilityReference: initial.policySnapshot.seriesCapabilityReference,
      ...(op.previousReference ? { previousReference: op.previousReference,
        retryCapabilityReference: initial.policySnapshot.seriesRetryReference } : {})
    }, { headers: cabupayAuthHeaders(), timeout: 10000, maxRedirects: 0 });
    const d = response.data;
    if (d?.clientReference !== String(op._id) || d?.depositId !== op.depositId || !uuid(d?.refundId))
      throw new Error("Réponse incohérente.");
    await withFinancialLocks("vendeur:" + initial.sellerId, async session => {
      await RefundOperation.updateOne({ _id: op._id, state: "SUBMITTING" },
        { $set: { state: "PROCESSING", gatewayId: d.refundId }, $push: { history: entry("PROCESSING", actor, "Transmission reçue.") } }, { session });
      await FinancialRefund.updateOne({ _id: dossierId, activeOperationId: String(op._id), state: "SUBMITTING" },
        { $set: { state: "PROCESSING" } }, { session });
    });
  } catch {
    await withFinancialLocks("vendeur:" + initial.sellerId, async session => {
      await RefundOperation.updateOne({ _id: op._id, state: "SUBMITTING" },
        { $set: { state: "UNKNOWN" }, $push: { history: entry("UNKNOWN", actor, "Réponse incertaine, fonds maintenus.") } }, { session });
      await FinancialRefund.updateOne({ _id: dossierId, activeOperationId: String(op._id), state: "SUBMITTING" },
        { $set: { state: "UNKNOWN" } }, { session });
    });
  }
  return RefundOperation.findById(op._id);
}

export async function refreshSeriesOperation(operationId: string) {
  if (!validId(operationId)) throw new ValidationError("Référence invalide.");
  const op: any = await RefundOperation.findById(operationId).lean();
  if (!op) throw new NotFoundError("Opération introuvable.");
  if (!["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW", "COMPLETED", "FAILED"].includes(op.state)) return op;
  const response = await axios.post(cabupayBaseUrl() + "/refunds/" + operationId + "/check", {}, {
    headers: cabupayAuthHeaders(), timeout: 6000, maxRedirects: 0
  });
  const d = response.data;
  if (d?.applicationId !== (process.env.CABUPAY_APP_ID || "CABUNETS") || d?.clientReference !== operationId ||
      d?.seriesReference !== op.dossierId || d?.depositId !== op.depositId || d?.currency !== op.currency ||
      !same(d?.amount, op.amount) || !uuid(d?.refundId) || (op.gatewayId && op.gatewayId !== d.refundId) ||
      !["UNKNOWN", "PROCESSING", "COMPLETED", "FAILED"].includes(d.status))
    throw new ConflictError("Réponse Cabupay incohérente.");
  let result: any;
  await withFinancialLocks("vendeur:" + op.sellerId, async session => {
    const current: any = await RefundOperation.findById(operationId).session(session);
    const r: any = await FinancialRefund.findById(op.dossierId).session(session);
    if (!current || !r) throw new NotFoundError("Dossier introuvable.");
    if (!current.active) {
      current.checkRequested = false; current.nextCheckAt = new Date(Date.now() + 60000);
      if (d.reviewRequired || (d.verifiedFinal && d.status !== current.state)) {
        r.reviewRequired = true;
        await RefundAdjustment.updateOne({ refundId: operationId }, { $set: { feeConflict: true },
          $setOnInsert: { sellerId: r.sellerId, currency: r.baseCurrency, sellerCredit: 0, platformDebit: 0,
            debtInitial: 0, recovered: 0, policyId: r.policyId } }, { session, upsert: true });
        current.history.push(entry("REVIEW", "gateway", "Contradiction après clôture."));
        await r.save({ session });
      }
      await current.save({ session });
      result = current; return;
    }
    if (r.activeOperationId !== operationId) throw new ConflictError("Opération active incohérente.");
    current.gatewayId = d.refundId;
    const final = !!d.verifiedFinal && ["COMPLETED", "FAILED"].includes(d.status) && !d.reviewRequired;
    const state = d.reviewRequired ? "REVIEW" : final ? d.status : d.status === "PROCESSING" ? "PROCESSING" : "UNKNOWN";
    if (state === "COMPLETED") {
      const a = current.allocation;
      await RefundAdjustment.create([{ refundId: operationId, sellerId: r.sellerId, currency: r.baseCurrency,
        sellerCredit: a.deficit, debtInitial: a.debt, sellerDebit: roundMoney(a.sellerBase + a.retainedCommission + a.originalParts.seller),
        platformDebit: roundMoney(a.platformBase - a.retainedCommission + a.originalParts.platform + a.deficit),
        pendingSellerFee: a.refundFee.sellerBase, pendingPlatformFee: a.refundFee.platformBase, policyId: r.policyId }], { session });
      const completed = await RefundOperation.find({ dossierId: op.dossierId, state: "COMPLETED" }).session(session).lean() as any[];
      const sum = completed.reduce((n, x) => n + units(x.amount, 2), units(op.amount, 2));
      r.completedAmount = decimal(sum, 2);
      const order: any = await Order.findById(r.orderId).session(session);
      if (!order || order.depositId !== r.depositId) throw new ConflictError("Commande modifiée.");
      order.refundFinancialStatus = sum === units(r.amount, 2) ? "FULL" : "PARTIAL";
      await order.save({ session });
    }
    if (["COMPLETED", "FAILED"].includes(state)) {
      for (const recipient of new Set([r.clientId, r.sellerId].filter(Boolean))) {
        const notificationId = createHash("sha256").update("refund-operation:" + operationId + ":" + state + ":" + recipient)
          .digest("hex").slice(0, 24);
        await Notification.updateOne({ _id: notificationId }, { $setOnInsert: {
          title: "Remboursement de commande", type: "private", receivers: [recipient], readBy: [], whatsappSent: false,
          body: "Commande " + r.orderId + (state === "COMPLETED" ? " · remboursement confirmé." : " · remboursement échoué.")
        } }, { upsert: true, session });
      }
    }
    current.state = state; current.verifiedFinal = final; current.active = !final;
    current.nextCheckAt = new Date(Date.now() + 60000); current.checkRequested = false;
    current.history.push(entry(state, "gateway", final ? "Résultat financier vérifié." : "Résultat à vérifier."));
    r.state = state; r.reviewRequired = state === "REVIEW";
    if (state === "FAILED" && !r.completedAmount)
      await Order.updateOne({ _id: r.orderId }, { $set: { refundSeriesActive: false } }, { session });
    await current.save({ session }); await r.save({ session }); result = current;
  });
  return result;
}

export async function confirmSeriesFee(operationId: string, actor: string, input: any, restitution: boolean) {
  const phrase = restitution ? "CONFIRMER LA RESTITUTION" : "CONFIRMER LES FRAIS";
  if (!validId(operationId) || input?.confirmation !== phrase || typeof input.amount !== "string" ||
      !/^\d{1,12}(?:\.\d{1,2})?$/.test(input.amount) || !/^[a-f0-9]{64}$/i.test(input.documentHash || "") ||
      typeof input.sourceReference !== "string" || !input.sourceReference.trim() || input.sourceReference.length > 120 ||
      !/^[A-Z]{3}$/.test(input.currency || "")) throw new ValidationError("Preuve examinée requise.");
  const op: any = await RefundOperation.findById(operationId).lean();
  if (!op) throw new NotFoundError("Opération introuvable.");
  return withFinancialLocks("vendeur:" + op.sellerId, async session => {
    const current: any = await RefundOperation.findById(operationId).session(session);
    const r: any = await FinancialRefund.findById(op.dossierId).session(session);
    const a: any = await RefundAdjustment.findOne({ refundId: operationId }).session(session);
    if (!current || current.state !== "COMPLETED" || !r || !a ||
        (restitution ? !current.allocation.initialFee : r.policySnapshot.refundFees !== "contract_fixed"))
      throw new ConflictError("Preuve incompatible avec l’opération.");
    const proof = { amount: input.amount, currency: input.currency, documentHash: input.documentHash.toLowerCase(),
      sourceReference: input.sourceReference.trim(), actor, at: new Date(), source: "reviewed_statement" };
    const key = restitution ? "restitutionEvidence" : "feeEvidence";
    const existing = a[key];
    if (existing) {
      if (existing.documentHash === proof.documentHash && existing.sourceReference === proof.sourceReference &&
          existing.amount === proof.amount && existing.currency === proof.currency) return a;
      a.feeConflict = true; r.reviewRequired = true;
    } else {
      if (restitution) {
        const ids = await RefundOperation.find({ dossierId: op.dossierId }).distinct("_id").session(session);
        const duplicate = await RefundAdjustment.exists({ refundId: { $in: ids.map(String), $ne: operationId },
          "restitutionEvidence.documentHash": proof.documentHash, "restitutionEvidence.sourceReference": proof.sourceReference }).session(session);
        const order: any = await Order.findById(op.orderId).session(session).lean();
        if (duplicate || input.currency !== op.currency || Number(input.amount) > current.allocation.initialFee ||
            !order?.settlementSnapshot?.rate) throw new ConflictError("Restitution déjà imputée ou incompatible.");
        const total = roundMoney(Number(input.amount) / order.settlementSnapshot.rate);
        const parts = current.allocation.originalParts;
        const cap = roundMoney(parts.seller + parts.platform);
        if (total > cap) throw new ConflictError("Restitution supérieure aux frais imputés.");
        const sellerCredit = Math.max(0, roundMoney(total - parts.platform),
          Math.min(parts.seller, roundMoney(total * (cap ? parts.seller / cap : 0))));
        a.sellerCredit = roundMoney(a.sellerCredit + sellerCredit);
        a.platformCredit = roundMoney((a.platformCredit || 0) + total - sellerCredit);
      } else {
        if (input.currency !== op.currency || !same(input.amount, current.allocation.refundFee.amount)) a.feeConflict = true;
        else {
          a.sellerDebit = roundMoney((a.sellerDebit || 0) + (a.pendingSellerFee || 0));
          a.platformDebit = roundMoney(a.platformDebit + (a.pendingPlatformFee || 0));
          a.pendingSellerFee = 0; a.pendingPlatformFee = 0;
        }
      }
      a[key] = proof;
      if (a.feeConflict) r.reviewRequired = true;
    }
    current.history.push(entry(a.feeConflict ? "REVIEW" : "EVIDENCE_CONFIRMED", actor, phrase));
    await current.save({ session }); await a.save({ session }); await r.save({ session }); return a;
  });
}

export async function claimDueSeriesRefund(now = new Date()) {
  return RefundOperation.findOneAndUpdate({ $or: [
    { active: true, state: ["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW"] }, { checkRequested: true }],
    nextCheckAt: { $lte: now } }, { $set: { nextCheckAt: new Date(now.getTime() + 60000) } },
  { sort: { nextCheckAt: 1 }, returnDocument: "after" });
}

export function startSeriesRefundWorker() {
  let running = false;
  managedInterval(async () => {
    if (running) return;
    running = true;
    try {
      const op = await claimDueSeriesRefund();
      if (op) {
        await refreshSeriesOperation(String(op._id));
      }
    } catch { /* Le résultat reste réservé. */ }
    finally { running = false; }
  }, 5000);
}
