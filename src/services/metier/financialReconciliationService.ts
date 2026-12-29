import mongoose, { ClientSession } from "mongoose";
import { randomUUID } from "crypto";
import { Order } from "../../models/Order";
import Retrait from "../../models/Retrait";
import { FinancialOpening } from "../../models/FinancialOpening";
import { Setting } from "../../models/Setting";
import User from "../../models/User";
import { CabupayFeeEvent } from "./cabupayFeeEvidence";
import { digest, Issue, reconcile, Scope } from "./financialReconciliationEngine";
import axios from "axios";
import { cabupayAuthHeaders, cabupayBaseUrl } from "../../utils/cabupayAuth";
import { walletService, IWalletInfo } from "./walletService";
import { FinancialRefund } from "../../models/FinancialRefund";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { HistoricalDecision } from "../../models/HistoricalDecision";

export class ReconciliationError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const LIMIT = 4000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function validateScope(input: any): Scope {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ReconciliationError(400, "Périmètre invalide.");
  const allowed = ["seller", "currency", "category", "from", "to", "compareGateway"];
  if (Object.keys(input).some(k => !allowed.includes(k))) throw new ReconciliationError(400, "Filtre inconnu.");
  if (input.seller !== undefined && (typeof input.seller !== "string" || !/^[a-f0-9]{24}$/i.test(input.seller))) throw new ReconciliationError(400, "Vendeur invalide.");
  if (input.currency !== undefined && !["USD", "CDF", "XOF", "FCFA"].includes(input.currency)) throw new ReconciliationError(400, "Devise invalide.");
  if (input.category !== undefined && !["orders", "withdrawals", "balances", "fees", "refunds", "historical"].includes(input.category)) throw new ReconciliationError(400, "Catégorie invalide.");
  for (const k of ["from", "to"]) if (input[k] !== undefined &&
    (typeof input[k] !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input[k]) || !Number.isFinite(Date.parse(input[k]))))
    throw new ReconciliationError(400, "Dates UTC ISO requises.");
  if (input.from && input.to && Date.parse(input.from) >= Date.parse(input.to)) throw new ReconciliationError(400, "Période invalide.");
  if (input.category === "balances" && (input.currency || input.from || input.to))
    throw new ReconciliationError(400, "Les soldes disponibles nécessitent l'historique complet.");
  if (input.compareGateway !== undefined && typeof input.compareGateway !== "boolean") throw new ReconciliationError(400, "Comparaison invalide.");
  return Object.fromEntries(allowed.filter(k => input[k] !== undefined).map(k => [k, input[k]])) as Scope;
}
function db() {
  const connection = mongoose.connection;
  if (!connection.db || process.env.FINANCIAL_RECONCILIATION_ENABLED !== "true" ||
    !process.env.FINANCIAL_RECONCILIATION_DB_NAME || connection.name !== process.env.FINANCIAL_RECONCILIATION_DB_NAME)
    throw new ReconciliationError(503, "Rapprochement désactivé pour cette base.");
  return connection.db;
}
async function bounded(query: any, session: ClientSession): Promise<any[]> {
  const rows = await query.sort({ _id: 1 }).limit(LIMIT + 1).maxTimeMS(15000).session(session).lean();
  if (rows.length > LIMIT) throw new ReconciliationError(413, "Volume supérieur à la limite. Réduisez le périmètre par vendeur.");
  return rows;
}
export async function readFinancialSnapshot(scope: Scope) {
  const session = await mongoose.startSession();
  let result: any;
  try {
    await session.withTransaction(async () => {
      const setting = await Setting.findOne().sort({ _id: 1 }).session(session).lean();
      if (!setting) throw new ReconciliationError(503, "Configuration financière absente.");
      const users = await bounded(User.find({ role: "vendeur", ...(scope.seller ? { _id: scope.seller } : {}) }).select("_id"), session);
      const sellerFilter = scope.seller ? { vendeurId: scope.seller } : {};
      const orders = await bounded(Order.find(sellerFilter).select("_id vendeurId price currency status depositId providerTransactionId depositPaymentStatus paymentConfirmedAt deliveredAt commercialSnapshot settlementSnapshot financialFeeSnapshot"), session);
      const openings = await bounded(FinancialOpening.find(sellerFilter), session);
      const refunds = await bounded(FinancialRefund.find(scope.seller ? { sellerId: scope.seller } : {}), session);
      const adjustments = await bounded(RefundAdjustment.find(scope.seller ? { sellerId: scope.seller } : {}), session);
      const historical = await bounded(HistoricalDecision.find(scope.seller ? { owner: "vendeur:" + scope.seller } : {}), session);
      const withdrawals = await bounded(Retrait.find(scope.seller
        ? { vendeurId: scope.seller, type: { $ne: "cabunet" } } : {}).select("_id vendeurId type amount currency status payoutId providerTransactionId payoutInitiationState payoutInitiationAt financialSnapshot financialFeeSnapshot validatedAt rejectedAt reconciliation.lastVerifiedAt reconciliation.gatewayStatus"), session);
      const refs = [...orders.map(x => String(x._id)), ...withdrawals.map(x => String(x._id))];
      const fees = await bounded(CabupayFeeEvent.find({ reference: { $in: refs } }).select("_id kind transactionId reference payload state receivedAt"), session);
      const sellers = users.map(x => String(x._id));
      const operational: Record<string, any> = {};
      if (!scope.currency && !scope.from && !scope.to && (!scope.category || scope.category === "balances")) {
        const wallets: IWalletInfo[] = [];
        for (const seller of sellers) {
          try {
            const wallet = await walletService.getWalletDisponible(seller, undefined, session);
            wallets.push(wallet);
            operational[seller] = { available: wallet.totalInBase.wallet, reserved: wallet.totalInBase.reservedRetraits + (wallet.totalInBase.reservedRefunds || 0),
              display: wallet.totalInDisplay };
          } catch { operational[seller] = { error: "wallet_unavailable" }; }
        }
        if (!scope.seller && wallets.length === sellers.length) {
          try {
            const wallet = await walletService.getCabunetWallet(undefined, session, wallets);
            const config = Setting.hydrate(setting);
            operational.cabunet = { available: Math.round(config.convertToBase(wallet.disponible, wallet.currency) * 100) / 100,
              reserved: Math.round(config.convertToBase(wallet.reservee, wallet.currency) * 100) / 100, display: wallet };
          } catch { operational.cabunet = { error: "wallet_unavailable" }; }
        }
      }
      result = { setting, sellers, orders, openings, withdrawals, refunds, adjustments, historical, fees, operational };
    }, { readConcern: { level: "snapshot" }, readPreference: "primary", writeConcern: { w: "majority" }, maxCommitTimeMS: 10000 });
    return result;
  } finally { await session.endSession(); }
}
export type GatewayReader = (kind: "order" | "withdrawal", reference: string) => Promise<any>;
const gatewayReader: GatewayReader = async (kind, reference) => {
  if (!UUID.test(reference)) throw new Error("Référence invalide.");
  const response = await axios.get(`${cabupayBaseUrl()}/${kind === "order" ? "payments" : "payouts"}/${encodeURIComponent(reference)}`, {
    headers: cabupayAuthHeaders(), maxRedirects: 0, timeout: 5000,
    validateStatus: status => status === 200 || status === 404
  });
  return response.status === 404 ? null : response.data;
};

export async function compareCabupay(report: ReturnType<typeof reconcile>, reader: GatewayReader = gatewayReader) {
  const checks: any[] = [];
  const candidates = report.movements.filter(m => m.reference && UUID.test(m.reference));
  const issue = (m: any, category: string, severity: Issue["severity"], observed?: string | number, expected?: string | number) => {
    report.issues.push({ id: digest([category, m.id, m.reference]).slice(0, 24), category, severity, entity: m.id,
      reference: m.reference, sources: ["Cabunets", "Cabupay"], reliability: "gateway_cached",
      cause: "Comparaison avec la dernière information conservée par Cabupay.", action: "Vérifier les pièces et la date de vérification.", observed, expected, currency: m.currency });
  };
  for (const m of candidates.slice(0, 20)) {
    try {
      const response = await reader(m.kind, m.reference);
      if (response === null) {
        issue(m, "gateway_reference_not_found", "important"); checks.push({ id: m.id, result: "not_found" }); continue;
      }
      const d = response?.data;
      if (!response?.success || !d || (m.kind === "order" ? d.depositId : d.payoutId) !== m.reference ||
        d.clientReference !== m.id) {
        issue(m, "gateway_identity_mismatch", "important"); checks.push({ id: m.id, result: "identity_mismatch" }); continue;
      }
      if (d.amount == null || !Number.isFinite(Number(d.amount)) || d.currency == null) {
        issue(m, "gateway_incomplete", "incomplete"); checks.push({ id: m.id, result: "incomplete" }); continue;
      }
      if (Number(d.amount) !== m.amount || d.currency !== m.currency) issue(m, "gateway_amount_currency", "important", String(d.amount) + " " + d.currency, String(m.amount) + " " + m.currency);
      const status = d.verification?.financialStatus || d.status;
      if (status === "COMPLETED" && (!d.verification?.lastVerifiedAt || d.resolution !== "provider_final"))
        issue(m, "gateway_verification_missing", "incomplete");
      if (!d.reviewRequired && status === "COMPLETED" && (m.kind === "order" ? m.paymentStatus !== "COMPLETED" : m.status !== "COMPLETED"))
        issue(m, "gateway_status_mismatch", "important", status, m.kind === "order" ? m.paymentStatus : m.status);
      if (!d.reviewRequired && status === "FAILED" && (m.kind === "order" ? m.paymentStatus === "COMPLETED" : m.status === "COMPLETED"))
        issue(m, "gateway_status_mismatch", "important", status, m.kind === "order" ? m.paymentStatus : m.status);
      if (d.reviewRequired || ["PENDING", "PROCESSING", "UNKNOWN"].includes(status)) issue(m, "gateway_uncertain", "followup");
      checks.push({ id: m.id, result: "read", status, reviewRequired: !!d.reviewRequired, verification: {
        source: d.verification?.verificationSource || d.verification?.source || null,
        lastVerifiedAt: d.verification?.lastVerifiedAt || null } });
    } catch { issue(m, "gateway_unavailable", "incomplete"); checks.push({ id: m.id, result: "unavailable" }); }
  }
  return { eligible: candidates.length, checked: checks.length, omitted: Math.max(0, candidates.length - 20), checks, mode: "cached_read_only" };
}
export async function createReconciliation(input: unknown) {
  const scope = validateScope(input);
  const database = db();
  if (scope.compareGateway && process.env.FINANCIAL_RECONCILIATION_GATEWAY_READ_ENABLED !== "true")
    throw new ReconciliationError(403, "Lecture Cabupay non autorisée.");
  const locks = database.collection<any>("financial_reconciliation_locks");
  const runs = database.collection<any>("financial_reconciliation_runs");
  const token = randomUUID();
  try {
    await locks.findOneAndUpdate({ _id: "global", expiresAt: { $lte: new Date() } },
      { $set: { token, expiresAt: new Date(Date.now() + 600000) } }, { upsert: true });
  } catch (e: any) {
    if (e?.code === 11000) throw new ReconciliationError(409, "Un rapprochement est déjà en cours.");
    throw e;
  }
  try {
    const snapshot = await readFinancialSnapshot(scope);
    const report = reconcile(snapshot, scope);
    const gateway = scope.compareGateway ? await compareCabupay(report) : { mode: "disabled" };
    const content = { reportVersion: "S03.4.1", scope, consistency: "mongodb_snapshot", gateway, ...report };
    const id = digest(content);
    const document = { _id: id, generatedAt: new Date(), ...content };
    if (Buffer.byteLength(JSON.stringify(document)) > 6000000)
      throw new ReconciliationError(413, "Rapport trop volumineux. Réduisez le périmètre.");
    await runs.updateOne({ _id: id }, { $setOnInsert: document }, { upsert: true });
    return await runs.findOne({ _id: id }, { projection: { movements: 0, issues: 0, sellerBalances: 0, fees: 0, financialEvents: 0, temporalExclusions: 0, historicalDecisions: 0, limitations: 0, "gateway.checks": 0 } });
  } finally { await locks.deleteOne({ _id: "global", token }); }
}
export async function getReconciliation(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new ReconciliationError(400, "Identifiant invalide.");
  const result = await db().collection<any>("financial_reconciliation_runs").findOne({ _id: id });
  if (!result) throw new ReconciliationError(404, "Rapport introuvable.");
  return result;
}
