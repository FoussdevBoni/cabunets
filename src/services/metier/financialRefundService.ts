import { assertFinancialInitiationsEnabled } from "../../operations/infrastructure";
import { managedInterval } from "../../operations/infrastructure";
import mongoose, { ClientSession } from "mongoose";
import axios from "axios";
import { FinancialRefund, RefundPolicy } from "../../models/FinancialRefund";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { FinancialOpening } from "../../models/FinancialOpening";
import { Order } from "../../models/Order";
import Reclamation from "../../models/Reclamation";
import { CabupayFeeEvent, feeEvidenceStatus } from "./cabupayFeeEvidence";
import { withFinancialLocks } from "./withdrawalReservation";
import { availableForReservation } from "./withdrawalAccounting";
import { roundMoney } from "./orderFinancialValues";
import { cabupayAuthHeaders, cabupayBaseUrl } from "../../utils/cabupayAuth";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../utils/errors";
import { affiliateLifecycleService } from "./affiliateLifecycleService";
import Notification from "../../models/Notification";
import { createHash } from "crypto";
import { refundAllocation, refundFunding, refundFeePlan, initialFeeParts } from "./refundAllocation";
import { validateShares } from "./transactionFees";

const id = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);
const uuid = (v: unknown): v is string => typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v);
const text = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.trim().length <= max;
const event = (state: string, actor: string, reason: string) => ({ state, actor, reason, at: new Date() });
const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.000001;

async function notifyRefundResult(r: any, state: string, session: ClientSession) {
  for (const recipient of new Set([r.clientId, r.sellerId].filter(Boolean))) {
    const notificationId = createHash("sha256").update("refund:" + r._id + ":" + state + ":" + recipient).digest("hex").slice(0, 24);
    await Notification.updateOne({ _id: notificationId }, { $setOnInsert: {
      title: "Remboursement de commande", type: "private", receivers: [recipient],
      body: "Commande " + r.orderId + (state === "COMPLETED" ? " · remboursement confirmé." : " · remboursement échoué."),
      readBy: [], whatsappSent: false
    } }, { upsert: true, session });
  }
}

export async function createRefundPolicy(input: any, actor: string) {
  if (!Number.isInteger(input?.deadlineHours) || input.deadlineHours < 1 || input.deadlineHours > 8760 ||
      typeof input.allowDelivered !== "boolean" || typeof input.evidenceRequired !== "boolean" ||
      !["reverse_full", "retain_net"].includes(input.commission) || !["block", "platform_advance", "platform_loss"].includes(input.insufficientFunds) ||
      !["verified_zero", "platform_covers", "split"].includes(input.originalFees) ||
      !["verified_zero", "contract_fixed"].includes(input.refundFees) ||
      !text(input.capabilityReference, 300) || (input.seriesCapabilityReference !== undefined &&
        (!text(input.seriesCapabilityReference, 300) || input.seriesAllocation !== "proportional_paid")) ||
      (input.seriesRetryReference !== undefined && (!input.seriesCapabilityReference || !text(input.seriesRetryReference, 300))))
    throw new ValidationError("Conditions et référence contractuelle explicites requises.");
  if (input.refundFees === "contract_fixed") {
    try { validateShares("withdrawal", input.refundFeeShares); }
    catch { throw new ValidationError("Répartition des frais de remboursement invalide."); }
  }
  if (input.originalFees === "split") {
    try { validateShares("withdrawal", { seller: input.originalFeeSellerPercent, platform: 100 - input.originalFeeSellerPercent }); }
    catch { throw new ValidationError("Répartition des frais initiaux invalide."); }
  }
  return RefundPolicy.create({ deadlineHours: input.deadlineHours, allowDelivered: input.allowDelivered,
    evidenceRequired: input.evidenceRequired, commission: input.commission, insufficientFunds: input.insufficientFunds,
    originalFees: input.originalFees, refundFees: input.refundFees,
    ...(input.originalFees === "split" ? { originalFeeSellerPercent: input.originalFeeSellerPercent } : {}),
    ...(input.refundFees === "contract_fixed" ? { refundFeeShares: input.refundFeeShares } : {}),
    capabilityReference: input.capabilityReference.trim(),
    ...(input.seriesCapabilityReference ? { seriesCapabilityReference: input.seriesCapabilityReference.trim(), seriesAllocation: input.seriesAllocation } : {}),
    ...(input.seriesRetryReference ? { seriesRetryReference: input.seriesRetryReference.trim() } : {}),
    state: "draft", author: actor });
}

export async function verifyRefundCapability(reference: string, feeMode = "verified_zero") {
  const capability = (await axios.get(cabupayBaseUrl() + "/refunds/capabilities", {
    headers: cabupayAuthHeaders(), timeout: 6000, maxRedirects: 0 })).data;
  if (!capability?.enabled || capability.mode !== "full" ||
      capability.feeMode !== (feeMode === "contract_fixed" ? "verified_fixed" : "verified_zero") ||
      (feeMode === "contract_fixed" && (!capability.fees || !Object.keys(capability.fees).length)) ||
      capability.reference !== reference)
    throw new ConflictError("Capacité contractuelle Cabupay non confirmée pour cette politique.");
  return capability;
}

export async function verifySeriesCapability(policy: any) {
  const capability = await verifyRefundCapability(policy.capabilityReference, policy.refundFees);
  if (!policy.seriesCapabilityReference || capability.series?.reference !== policy.seriesCapabilityReference ||
      !capability.series?.partial || !capability.series?.multiple || !capability.series?.precision ||
      (policy.seriesRetryReference && policy.seriesRetryReference !== capability.series.retryReference) ||
      (policy.refundFeeSchedule && JSON.stringify(policy.refundFeeSchedule) !== JSON.stringify(capability.fees)))
    throw new ConflictError("Capacité de série non attestée.");
  return capability.series;
}

export async function activateRefundPolicy(policyId: string, actor: string, confirmation: string) {
  if (!id(policyId) || confirmation !== "ACTIVER") throw new ValidationError("Confirmation explicite requise.");
  const draft: any = await RefundPolicy.findOne({ _id: policyId, state: "draft" }).lean();
  if (!draft) throw new ConflictError("Brouillon introuvable.");
  const capability = await verifyRefundCapability(draft.capabilityReference, draft.refundFees);
  if (draft.seriesCapabilityReference) await verifySeriesCapability(draft);
  return withFinancialLocks("cabunet", async session => {
    const policy: any = await RefundPolicy.findOne({ _id: policyId, state: "draft" }).session(session);
    if (!policy) throw new ConflictError("Brouillon introuvable.");
    await RefundPolicy.updateMany({ state: "active" }, { $set: { state: "retired" } }, { session });
    policy.state = "active"; policy.activatedBy = actor; policy.activatedAt = new Date();
    if (draft.refundFees === "contract_fixed") policy.refundFeeSchedule = capability.fees;
    await policy.save({ session }); return policy;
  });
}

export async function disableRefundPolicy(actor: string, confirmation: string) {
  if (confirmation !== "DÉSACTIVER") throw new ValidationError("Confirmation explicite requise.");
  return withFinancialLocks("cabunet", async session => {
    const policy: any = await RefundPolicy.findOneAndUpdate({ state: "active" },
      { $set: { state: "retired", activatedBy: actor, activatedAt: new Date() } }, { session, returnDocument: "after" });
    if (!policy) throw new ConflictError("Aucune politique active.");
    return policy;
  });
}

export async function eligible(orderId: string, session?: ClientSession) {
  const order: any = await Order.findById(orderId).session(session || null).lean();
  const policy: any = await RefundPolicy.findOne({ state: "active" }).session(session || null).lean();
  if (!policy) throw new ConflictError("Aucune politique de remboursement active.");
  if (!order || !["COMPLETED", "DELIVERED"].includes(order.status) ||
      (order.status === "DELIVERED" && !policy.allowDelivered) || order.depositPaymentStatus !== "COMPLETED" ||
      !uuid(order.depositId) || !order.paymentConfirmedAt || !order.settlementSnapshot ||
      !Number.isFinite(+new Date(order.paymentConfirmedAt)) ||
      Date.now() > +new Date(order.paymentConfirmedAt) + policy.deadlineHours * 3600000)
    throw new ConflictError("Paiement ou commande non éligible, ou dossier historique à vérifier.");
  const snap = order.settlementSnapshot;
  if (await FinancialOpening.exists({ orderId }).session(session || null))
    throw new ConflictError("Contribution historique approuvée à rapprocher avant remboursement.");
  if (!Number.isFinite(order.price) || order.price <= 0 || !Number.isFinite(snap.baseSellerNet) ||
      !Number.isFinite(snap.baseCommission) || snap.baseSellerNet < 0 || snap.baseCommission < 0 ||
      !sameMoney(roundMoney(snap.baseSellerNet + snap.baseCommission), snap.baseAmount) ||
      snap.currency !== order.currency || !sameMoney(snap.saleAmount, order.price))
    throw new ConflictError("Instantané financier incomplet.");
  const events = await CabupayFeeEvent.find({ kind: "deposit", transactionId: order.depositId,
    reference: orderId }).session(session || null).lean();
  const evidence: any = feeEvidenceStatus(events);
  if (evidence.level !== "confirmed" || evidence.current?.totals?.length !== 1 ||
      evidence.current.totals[0].currency !== order.currency)
    throw new ConflictError("Frais initiaux non confirmés. Examen requis.");
  const allocation = refundAllocation(order, policy, evidence.current.totals[0].amount);
  return { order, policy, snap, allocation };
}

export async function refundAvailable(orderId: string, clientId: string) {
  if (!id(orderId)) return false;
  try {
    const { order } = await eligible(orderId);
    return String(order.clientId) === clientId && !(await FinancialRefund.exists({ orderId }));
  } catch { return false; }
}

export async function simulateRefund(orderId: string) {
  if (!id(orderId)) throw new ValidationError("Commande invalide.");
  const { order, policy, snap, allocation } = await eligible(orderId);
  const seller = await availableForReservation("vendeur:" + order.vendeurId);
  const platform = await availableForReservation("cabunet");
  const feePlan = refundFeePlan(order, policy);
  let funding: ReturnType<typeof refundFunding> | null = null;
  const retained = policy.commission === "retain_net" ? snap.baseCommission : 0;
  const original = initialFeeParts(allocation.feeBase, policy);
  try { funding = refundFunding(roundMoney(snap.baseSellerNet + feePlan.sellerBase + retained + original.seller), snap.baseCommission - retained,
    roundMoney(original.platform + feePlan.platformBase), seller.available, platform.available, policy.insufficientFunds); } catch { /* simulation insuffisante */ }
  return { orderId, policyId: String(policy._id), amount: allocation.paid, currency: order.currency,
    sellerBase: snap.baseSellerNet, platformBase: snap.baseCommission, baseCurrency: snap.baseCurrency,
    sellerAvailable: seller.available, platformAvailable: platform.available,
    sufficient: !!funding && seller.raw >= 0 && platform.raw >= 0, allocation, funding,
    estimatedRefundFee: feePlan.amount, confirmedRefundFee: null, initialFeeRestitution: "unknown", feePlan };
}

export async function requestRefund(orderId: string, actor: string, role: string, reason: unknown,
  evidence?: unknown, reclamationId?: unknown, series = false) {
  if (!id(orderId) || !text(reason, 500) || (evidence !== undefined && !text(evidence, 1000)) ||
      (reclamationId !== undefined && !id(reclamationId))) throw new ValidationError("Demande invalide.");
  const { order, policy, snap, allocation } = await eligible(orderId);
  if (series) {
    if (role !== "admin") throw new ForbiddenError("Administration requise.");
    await verifySeriesCapability(policy);
  }
  if (role !== "admin" && (role !== "client" || !order.clientId || String(order.clientId) !== actor))
    throw new ForbiddenError("Commande non accessible.");
  if (policy.evidenceRequired && !text(evidence, 1000)) throw new ValidationError("Justificatif requis.");
  if (reclamationId) {
    const complaint = await Reclamation.findById(reclamationId).lean();
    if (!complaint || !complaint.linkedEntities?.some(x => x.type === "order" && x.id === orderId) ||
        (role !== "admin" && complaint.userId !== actor)) throw new ForbiddenError("Réclamation non accessible.");
  }
  try {
    return await FinancialRefund.create({ orderId, series, sellerId: String(order.vendeurId), clientId: order.clientId,
      depositId: order.depositId, policyId: String(policy._id), policySnapshot: policy, state: "REQUESTED",
      reason: reason.trim(), ...(evidence ? { evidence } : {}), ...(reclamationId ? { reclamationId } : {}),
      amount: String(allocation.paid), currency: order.currency, baseCurrency: snap.baseCurrency, allocation,
      sellerBase: snap.baseSellerNet, platformBase: snap.baseCommission, estimatedRefundFee: refundFeePlan(order, policy).amount,
      requestedBy: actor, history: [event("REQUESTED", actor, "Demande enregistrée.")] });
  } catch (e: any) {
    if (e.code === 11000) throw new ConflictError("Un dossier existe déjà pour cette commande ou ce dépôt.");
    throw e;
  }
}

export async function decideRefund(refundId: string, actor: string, action: string, confirmation: string) {
  if (!id(refundId) || !["review", "reject", "approve"].includes(action) ||
      confirmation !== ({ review: "EXAMINER", reject: "REFUSER", approve: "APPROUVER" } as Record<string, string>)[action])
    throw new ValidationError("Confirmation invalide.");
  const initial: any = await FinancialRefund.findById(refundId).lean();
  if (!initial) throw new NotFoundError("Dossier introuvable.");
  if (initial.series) throw new ConflictError("Utiliser les actions du registre de série.");
  return withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const r: any = await FinancialRefund.findById(refundId).session(session);
    if (!r || !["REQUESTED", "REVIEWING", ...(action === "reject" ? ["APPROVED"] : [])].includes(r.state))
      throw new ConflictError("Dossier déjà traité.");
    if (action === "approve") {
      const { order, policy, snap, allocation } = await eligible(r.orderId, session);
      if (String(policy._id) !== r.policyId || snap.baseCurrency !== r.baseCurrency ||
          !sameMoney(snap.baseSellerNet, r.sellerBase) || !sameMoney(snap.baseCommission, r.platformBase))
        throw new ConflictError("Conditions modifiées. Vérification requise.");
      const seller = await availableForReservation("vendeur:" + r.sellerId, session);
      const platform = await availableForReservation("cabunet", session);
      if (seller.setting.baseCurrency !== r.baseCurrency || seller.raw < 0 || platform.raw < 0)
        throw new ConflictError("Fonds vendeur ou plateforme insuffisants.");
      const feePlan = refundFeePlan(order, policy);
      const retained = policy.commission === "retain_net" ? r.platformBase : 0;
      const original = initialFeeParts(allocation.feeBase, policy);
      const funding = refundFunding(roundMoney(r.sellerBase + feePlan.sellerBase + retained + original.seller), r.platformBase - retained,
        roundMoney(original.platform + feePlan.platformBase),
        seller.available, platform.available, policy.insufficientFunds);
      r.allocation = { ...allocation, ...funding, refundFee: feePlan, retainedCommission: retained, originalParts: original };
    }
    r.state = action === "approve" ? "APPROVED" : action === "reject" ? "REJECTED" : "REVIEWING";
    if (action === "approve") r.approvedBy = actor;
    r.history.push(event(r.state, actor, confirmation));
    await r.save({ session }); return r;
  });
}

// A signed callback and a manual refresh both use the authenticated gateway view.
export async function refreshRefund(refundId: string) {
  const r: any = await FinancialRefund.findById(refundId).lean();
  if (r?.series) throw new ConflictError("Consulter l’opération de série.");
  if (!r || !["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW", "COMPLETED", "FAILED"].includes(r.state)) return r;
  const response = await axios.post(cabupayBaseUrl() + "/refunds/" + r._id + "/check", {}, {
    headers: cabupayAuthHeaders(), timeout: 6000, maxRedirects: 0 });
  const data = response.data;
  if (data?.applicationId !== (process.env.CABUPAY_APP_ID || "CABUNETS") ||
      data?.clientReference !== String(r._id) || data?.depositId !== r.depositId ||
      data?.currency !== r.currency || Number(data?.amount) !== Number(r.amount) || !uuid(data?.refundId) ||
      (r.gatewayId && r.gatewayId !== data.refundId)) throw new ConflictError("Réponse Cabupay incohérente.");
  if (!["UNKNOWN", "PROCESSING", "COMPLETED", "FAILED"].includes(data.status)) throw new ConflictError("Statut inconnu.");
  let result: any;
  await withFinancialLocks("vendeur:" + r.sellerId, async session => {
    const current: any = await FinancialRefund.findById(refundId).session(session);
    if (!current) throw new NotFoundError("Dossier introuvable.");
    if (["COMPLETED", "FAILED"].includes(current.state)) {
      if (data.reviewRequired || (["COMPLETED", "FAILED"].includes(data.status) && data.status !== current.state)) {
        current.reviewRequired = true;
        current.history.push(event("REVIEW", "gateway", "Contradiction après clôture."));
        // A settled order remains settled. Preserve the anomaly for administrative review.
      }
      current.checkRequested = false;
      await current.save({ session });
      result = current; return;
    }
    if (!["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW"].includes(current.state))
      throw new ConflictError("État incompatible.");
    const state = data.reviewRequired ? "REVIEW" : data.status === "UNKNOWN" ? "UNKNOWN" : data.status;
    if (state === "COMPLETED") {
      const order: any = await Order.findById(current.orderId).session(session);
      if (!order || !["COMPLETED", "DELIVERED"].includes(order.status) || order.depositId !== current.depositId)
        throw new ConflictError("Commande modifiée. Vérification requise.");
      order.status = "REFUNDED"; order.reversalReason = current.reason;
      order.reversalReference = data.refundId; order.reversedAt = new Date();
      const a = current.allocation;
      if (a && (a.feeBase || a.deficit || a.retainedCommission || current.policySnapshot.refundFees === "contract_fixed")) {
        await RefundAdjustment.create([{ refundId: String(current._id), sellerId: current.sellerId,
          currency: current.baseCurrency, sellerCredit: a.deficit,
          platformDebit: roundMoney((a.originalParts?.platform ?? a.feeBase) + a.deficit), debtInitial: a.debt,
          sellerDebit: roundMoney((a.retainedCommission || 0) + (a.originalParts?.seller || 0)),
          platformCredit: a.retainedCommission || 0,
          pendingSellerFee: a.refundFee?.sellerBase || 0, pendingPlatformFee: a.refundFee?.platformBase || 0,
          policyId: current.policyId }], { session });
      }
      await order.save({ session });
    }
    current.state = state; current.gatewayId = data.refundId;
    current.checkRequested = false; current.reviewRequired = !!data.reviewRequired;
    if (["COMPLETED", "FAILED"].includes(state)) await notifyRefundResult(current, state, session);
    current.nextCheckAt = new Date(Date.now() + 60000);
    current.history.push(event(state, "gateway", "Statut vérifié auprès de Cabupay."));
    await current.save({ session }); result = current;
  });
  if (result?.state === "COMPLETED") await affiliateLifecycleService.safelySync(r.orderId);
  return result;
}

export async function executeRefund(refundId: string, actor: string, confirmation: string) {
    assertFinancialInitiationsEnabled();
  if (!id(refundId) || confirmation !== "REMBOURSER") throw new ValidationError("Confirmation explicite requise.");
  const callbackUrl = process.env.CABUPAY_REFUND_CALLBACK_URL;
  if (!callbackUrl || !callbackUrl.startsWith("https://")) throw new ConflictError("Notification Cabupay non configurée.");
  const headers = cabupayAuthHeaders(), base = cabupayBaseUrl();
  const initial: any = await FinancialRefund.findById(refundId).lean();
  if (!initial) throw new NotFoundError("Dossier introuvable.");
  if (initial.series) throw new ConflictError("Utiliser les actions du registre de série.");
  const capability = await verifyRefundCapability(initial.policySnapshot.capabilityReference, initial.policySnapshot.refundFees);
  if (initial.policySnapshot.refundFees === "contract_fixed" &&
      JSON.stringify(capability.fees) !== JSON.stringify(initial.policySnapshot.refundFeeSchedule))
    throw new ConflictError("Tarif contractuel modifié. Vérification requise.");
  const r: any = await withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const current: any = await FinancialRefund.findOne({ _id: refundId, state: "APPROVED" }).session(session);
    if (!current) throw new ConflictError("Dossier déjà transmis ou non approuvé.");
    const { policy, snap, allocation } = await eligible(current.orderId, session);
    if (String(policy._id) !== current.policyId || !sameMoney(snap.baseSellerNet, current.sellerBase) ||
        !sameMoney(snap.baseCommission, current.platformBase) ||
        !sameMoney(allocation.paid, Number(current.amount)) ||
        !sameMoney(allocation.feeBase, current.allocation?.feeBase ?? 0))
      throw new ConflictError("Conditions modifiées. Vérification requise.");
    current.state = "SUBMITTING"; current.nextCheckAt = new Date(Date.now() + 60000);
    current.history.push(event("SUBMITTING", actor, "Transmission confirmée par l’administrateur."));
    await current.save({ session }); return current;
  });
  try {
    const response = await axios.post(base + "/refunds/initiate", { depositId: r.depositId,
      clientReference: String(r._id), amount: r.amount, currency: r.currency, callbackUrl,
      capabilityReference: r.policySnapshot.capabilityReference, estimatedFee: r.estimatedRefundFee },
    { headers, timeout: 10000, maxRedirects: 0 });
    const d = response.data;
    if (d?.clientReference !== String(r._id) || d?.depositId !== r.depositId || !uuid(d?.refundId))
      throw new Error("Réponse incohérente.");
    await FinancialRefund.updateOne({ _id: r._id, state: "SUBMITTING" }, {
      $set: { gatewayId: d.refundId, state: "PROCESSING" }, $push: { history: event("PROCESSING", actor, "Transmission reçue.") } });
  } catch {
    await FinancialRefund.updateOne({ _id: r._id, state: "SUBMITTING" }, {
      $set: { state: "UNKNOWN" }, $push: { history: event("UNKNOWN", actor, "Réponse incertaine, fonds maintenus.") } });
  }
  return FinancialRefund.findById(refundId);
}

export function startRefundReviewWorker() {
  let running = false;
  managedInterval(async () => {
    if (running) return; running = true;
    try {
      const r: any = await FinancialRefund.findOneAndUpdate({ $or: [
        { state: { $in: ["SUBMITTING", "PROCESSING", "UNKNOWN"] } }, { checkRequested: true }], series: { $ne: true },
        nextCheckAt: { $lte: new Date() } }, { $set: { nextCheckAt: new Date(Date.now() + 60000) } },
      { sort: { nextCheckAt: 1 }, returnDocument: "after" });
      if (r) await refreshRefund(String(r._id));
      await recoverNextRefundDebt();
    } catch { /* Aucune libération sur erreur de consultation. */ }
    finally { running = false; }
  }, 5000);
}

// Recovery and withdrawal reservations share the same wallet locks.
export async function recoverNextRefundDebt() {
  const candidates: any[] = await RefundAdjustment.find({ $expr: { $lt: ["$recovered", "$debtInitial"] } })
    .sort({ createdAt: 1 }).limit(100).lean();
  for (const candidate of candidates) {
    await withFinancialLocks("vendeur:" + candidate.sellerId, async session => {
      const a: any = await RefundAdjustment.findById(candidate._id).session(session);
      if (!a || a.recovered >= a.debtInitial) return;
      const balance = await availableForReservation("vendeur:" + a.sellerId, session, undefined, true);
      if (a.currency !== balance.setting.baseCurrency) throw new ConflictError("Devise de créance incompatible.");
      const amount = roundMoney(Math.min(Math.max(0, balance.raw), a.debtInitial - a.recovered));
      if (!amount) return;
      a.recovered = roundMoney(a.recovered + amount);
      a.recoveries.push({ amount, at: new Date() });
      await a.save({ session });
    });
  }
}

export async function confirmRefundFee(refundId: string, actor: string, input: any) {
  if (!id(refundId) || input?.confirmation !== "CONFIRMER LES FRAIS" ||
      typeof input.amount !== "string" || !/^\d{1,12}(?:\.\d{1,2})?$/.test(input.amount) ||
      !/^[a-f0-9]{64}$/i.test(input.documentHash || "") || !text(input.sourceReference, 120) ||
      !/^[A-Z]{3}$/.test(input.currency || ""))
    throw new ValidationError("Preuve de frais et confirmation explicite requises.");
  const initial: any = await FinancialRefund.findById(refundId).lean();
  if (!initial) throw new NotFoundError("Dossier introuvable.");
  return withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const r: any = await FinancialRefund.findById(refundId).session(session);
    const a: any = await RefundAdjustment.findOne({ refundId }).session(session);
    if (!r || r.state !== "COMPLETED" || r.policySnapshot.refundFees !== "contract_fixed" || !a)
      throw new ConflictError("Frais non confirmables pour ce dossier.");
    const evidence = { amount: input.amount, currency: input.currency, documentHash: input.documentHash.toLowerCase(),
      sourceReference: input.sourceReference.trim(), source: "reviewed_statement", actor, at: new Date() };
    if (a.feeEvidence) {
      if (a.feeEvidence.documentHash === evidence.documentHash &&
          a.feeEvidence.amount === evidence.amount && a.feeEvidence.currency === evidence.currency) return r;
      a.feeConflict = true;
    } else {
      a.feeEvidence = evidence;
      if (input.currency !== r.currency || !sameMoney(Number(input.amount), Number(r.estimatedRefundFee))) {
        a.feeConflict = true;
      } else {
        a.sellerDebit = roundMoney((a.sellerDebit || 0) + (a.pendingSellerFee || 0));
        a.platformDebit = roundMoney(a.platformDebit + (a.pendingPlatformFee || 0));
        a.pendingSellerFee = 0; a.pendingPlatformFee = 0;
        r.confirmedRefundFee = input.amount;
      }
    }
    if (a.feeConflict) { r.reviewRequired = true; r.state = "COMPLETED"; }
    r.history.push(event(a.feeConflict ? "REVIEW" : "FEE_CONFIRMED", actor,
      a.feeConflict ? "Preuve de frais contradictoire, réservations maintenues." : "Frais confirmés sur pièce examinée."));
    await a.save({ session }); await r.save({ session }); return r;
  });
}

export async function confirmInitialFeeRestitution(refundId: string, actor: string, input: any) {
  if (!id(refundId) || input?.confirmation !== "CONFIRMER LA RESTITUTION" ||
      typeof input.amount !== "string" || !/^\d{1,12}(?:\.\d{1,2})?$/.test(input.amount) ||
      !/^[a-f0-9]{64}$/i.test(input.documentHash || "") || !text(input.sourceReference, 120) ||
      !/^[A-Z]{3}$/.test(input.currency || ""))
    throw new ValidationError("Preuve de restitution et confirmation explicite requises.");
  const initial: any = await FinancialRefund.findById(refundId).lean();
  if (!initial) throw new NotFoundError("Dossier introuvable.");
  return withFinancialLocks("vendeur:" + initial.sellerId, async session => {
    const r: any = await FinancialRefund.findById(refundId).session(session);
    const a: any = await RefundAdjustment.findOne({ refundId }).session(session);
    const order: any = await Order.findById(initial.orderId).session(session).lean();
    if (!r || r.state !== "COMPLETED" || !a || !order?.settlementSnapshot ||
        !r.allocation?.initialFee || input.currency !== r.currency || Number(input.amount) > r.allocation.initialFee)
      throw new ConflictError("Restitution incompatible avec les frais initiaux.");
    const proof = { amount: input.amount, currency: input.currency, documentHash: input.documentHash.toLowerCase(),
      sourceReference: input.sourceReference.trim(), source: "reviewed_statement", actor, at: new Date() };
    if (a.restitutionEvidence) {
      if (a.restitutionEvidence.documentHash === proof.documentHash && a.restitutionEvidence.amount === proof.amount) return r;
      a.feeConflict = true; r.reviewRequired = true;
      r.history.push(event("REVIEW", actor, "Preuves de restitution contradictoires."));
    } else {
      const rate = order.settlementSnapshot.rate;
      if (!Number.isFinite(rate) || rate <= 0 || order.settlementSnapshot.baseCurrency !== r.baseCurrency)
        throw new ConflictError("Taux historique incompatible.");
      a.restitutionEvidence = proof;
      const amountBase = roundMoney(Number(input.amount) / rate);
      const parts = initialFeeParts(amountBase, r.policySnapshot);
      a.platformCredit = roundMoney((a.platformCredit || 0) + parts.platform);
      a.sellerCredit = roundMoney(a.sellerCredit + parts.seller);
      r.initialFeeRestitution = "confirmed:" + input.amount;
      r.history.push(event("INITIAL_FEE_CONFIRMED", actor, "Restitution des frais vérifiée sur pièce."));
    }
    await a.save({ session }); await r.save({ session }); return r;
  });
}
