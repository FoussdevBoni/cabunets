import { HistoricalDecision, HistoricalEvidence } from "../../models/HistoricalDecision";
import { FinancialOpening } from "../../models/FinancialOpening";
import { Setting } from "../../models/Setting";
import { digest } from "./financialReconciliationEngine";
import { historicalSnapshot, readHistoricalSnapshot, historicalDiagnostic, validOwner } from "./historicalSnapshot";
import { withFinancialLocks } from "./withdrawalReservation";
import { roundMoney } from "./orderFinancialValues";
import { ConflictError, NotFoundError, ValidationError } from "../../utils/errors";
import { isReserved } from "./withdrawalAccounting";

const id = (x: unknown): x is string => typeof x === "string" && /^[a-f\d]{24}$/i.test(x);
const uuid = (x: unknown): x is string => typeof x === "string" && /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(x);
const text = (x: unknown, max: number): x is string => typeof x === "string" && !!x.trim() && x.trim().length <= max;
const money = (x: unknown) => typeof x === "string" && /^\d{1,10}(?:\.\d{1,2})?$/.test(x) ? Number(x) : NaN;
const rateValue = (x: unknown) => typeof x === "string" && /^\d{1,10}(?:\.\d{1,8})?$/.test(x) ? Number(x) : NaN;
const close = (a: number, b: number) => Math.abs(a - b) < 0.000001;
const safeMoney = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1e10;
const rounded = (n: number) => roundMoney(n);
const signed = (n: number) => n < 0 ? -roundMoney(-n) : roundMoney(n);
type Kind = "opening" | "withdrawal" | "credit" | "debit" | "compensation" | "hold" | "conflict" | "resolve";
type Proposal = { requestId: string; owner: string; kind: Kind; sourceKind: "order" | "withdrawal" | "decision";
  sourceId: string; classification: "verified" | "calculable" | "estimated" | "unknown" | "conflict";
  reason: string; evidenceId?: string; amount?: string; commission?: string; sellerNet?: string; rate?: string; walletDebit?: string };
function parse(input: any): Proposal {
  const allowed = ["requestId", "owner", "kind", "sourceKind", "sourceId", "classification", "reason", "evidenceId",
    "amount", "commission", "sellerNet", "rate", "walletDebit"];
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k)) ||
      !uuid(input.requestId) || !validOwner(input.owner) ||
      !["opening", "withdrawal", "credit", "debit", "compensation", "hold", "conflict", "resolve"].includes(input.kind) ||
      !["order", "withdrawal", "decision"].includes(input.sourceKind) || !id(input.sourceId) ||
      !["verified", "calculable", "estimated", "unknown", "conflict"].includes(input.classification) ||
      !text(input.reason, 1000) || (input.evidenceId !== undefined && !id(input.evidenceId)))
    throw new ValidationError("Décision historique invalide.");
  return Object.fromEntries(allowed.filter(k => input[k] !== undefined).map(k => [k, k === "reason" ? input[k].trim() : input[k]])) as Proposal;
}
function sourceFor(data: Awaited<ReturnType<typeof historicalSnapshot>>, p: Proposal): any {
  const source = p.sourceKind === "order" ? data.orders.find(o => String(o._id) === p.sourceId)
    : p.sourceKind === "withdrawal" ? data.withdrawals.find(w => String(w._id) === p.sourceId)
    : data.historical.find(d => String(d._id) === p.sourceId && d.owner === p.owner);
  if (!source) throw new NotFoundError("Source historique introuvable dans ce périmètre.");
  if (p.sourceKind === "order" && p.owner !== "cabunet" && "vendeurId" in source &&
      String(source.vendeurId) !== p.owner.slice(8)) throw new ValidationError("Vendeur incompatible.");
  if (p.sourceKind === "withdrawal") {
    const owner = source.type === "cabunet" ? "cabunet" : "vendeur:" + String(source.vendeurId);
    if (owner !== p.owner) throw new ValidationError("Retrait d’un autre portefeuille.");
  }
  return source;
}
async function evaluate(data: Awaited<ReturnType<typeof historicalSnapshot>>, p: Proposal, session: any) {
  const source = sourceFor(data, p), base = data.setting.baseCurrency;
  const financial = !["hold", "conflict"].includes(p.kind);
  const evidence: any = p.evidenceId ? await HistoricalEvidence.findById(p.evidenceId).session(session).lean() : null;
  if (financial && !evidence) throw new ValidationError("Justificatif privé enregistré requis.");
  if (financial && !["verified", "calculable", "estimated"].includes(p.classification))
    throw new ValidationError("Une valeur inconnue ou contradictoire ne peut être appliquée.");
  if (["credit", "debit", "compensation", "withdrawal", "resolve"].includes(p.kind) &&
      !["verified", "calculable"].includes(p.classification)) throw new ValidationError("Preuve vérifiée ou calculable requise.");
  let delta = 0, claimKey = "", details: any = {}, impact: number | null = 0;
  if (p.kind === "opening") {
    if (p.sourceKind !== "order" || p.owner !== "vendeur:" + String(source.vendeurId) ||
        !["COMPLETED", "DELIVERED"].includes(source.status) || source.settlementSnapshot || source.financialFeeSnapshot ||
        data.openings.some(o => String(o.orderId) === p.sourceId) || data.refunds.some(r => r.orderId === p.sourceId))
      throw new ConflictError("Seule une vente historique sans ouverture ni règlement figé peut être remplacée.");
    const commission = money(p.commission), net = money(p.sellerNet), rate = rateValue(p.rate);
    if (![commission, net, source.price].every(safeMoney) || !Number.isFinite(rate) || rate <= 0 ||
        !source.currency || !close(commission + net, source.price) ||
        (source.currency === base && rate !== 1) || (source.commercialSnapshot &&
          (!close(source.commercialSnapshot.commission, commission) || !close(source.commercialSnapshot.sellerNet, net))))
      throw new ValidationError("Montants ou taux historiques incohérents.");
    const baseAmount = rounded(source.price / rate), baseCommission = rounded(commission / rate);
    const baseSellerNet = rounded(baseAmount - baseCommission);
    if (![baseAmount, baseCommission, baseSellerNet].every(safeMoney)) throw new ValidationError("Conversion hors limite.");
    const currentRate = source.currency === base ? 1 : (data.setting.exchangeRates as any[])?.find(r => r.currency === source.currency && r.isActive)?.rate;
    const oldNet = source.commercialSnapshot?.sellerNet ?? source.price - source.price * data.setting.commissionRate / 100;
    const oldCommission = source.commercialSnapshot?.commission ?? source.price * data.setting.commissionRate / 100;
    impact = currentRate > 0 ? signed(baseSellerNet - oldNet / currentRate) : null;
    details = { currency: source.currency, commission, sellerNet: net, rate, baseAmount, baseCommission, baseSellerNet,
      platformImpact: currentRate > 0 ? signed(baseCommission - oldCommission / currentRate) : null };
    claimKey = "opening:" + p.sourceId;
  } else if (p.kind === "withdrawal") {
    if (p.sourceKind !== "withdrawal" || source.financialSnapshot || (source.status !== "COMPLETED" && !isReserved(source)))
      throw new ConflictError("Retrait historique non éligible. Une réservation incertaine reste conservée.");
    const rate = rateValue(p.rate), walletDebit = money(p.walletDebit);
    if (!Number.isFinite(rate) || rate <= 0 || !safeMoney(walletDebit) || walletDebit < source.amount ||
        !source.currency || (source.currency === base && rate !== 1) ||
        (source.financialFeeSnapshot && !close(Number(source.financialFeeSnapshot.walletDebit), walletDebit)))
      throw new ValidationError("Débit ou taux historique invalide.");
    const baseAmount = rounded(walletDebit / rate);
    if (!safeMoney(baseAmount) || baseAmount <= 0) throw new ValidationError("Conversion invalide.");
    details = { currency: source.currency, amount: source.amount, walletDebit, rate, baseAmount, state: source.status };
    claimKey = "withdrawal:" + p.sourceId;
    const currentRate = source.currency === base ? 1 : (data.setting.exchangeRates as any[])?.find(r => r.currency === source.currency && r.isActive)?.rate;
    impact = currentRate > 0 ? signed(source.amount / currentRate - baseAmount) : null;
  } else if (["credit", "debit", "compensation"].includes(p.kind)) {
    if (p.kind === "compensation") {
      if (p.sourceKind !== "decision" || !["credit", "debit"].includes(source.kind))
        throw new ValidationError("Correction initiale monétaire requise.");
      delta = -source.delta; claimKey = "compensation:" + p.sourceId;
    } else {
      if (p.sourceKind === "decision") throw new ValidationError("Source financière requise.");
      const recorded = p.sourceKind === "order"
        ? data.openings.some(o => String(o.orderId) === p.sourceId)
        : data.historical.some(d => d.kind === "withdrawal" && d.sourceId === p.sourceId);
      if (!recorded) throw new ConflictError("Établir d’abord la contribution historique et sa devise de base.");
      const amount = money(p.amount);
      if (!safeMoney(amount) || amount <= 0) throw new ValidationError("Montant positif requis.");
      delta = p.kind === "credit" ? amount : -amount;
      claimKey = "adjustment:" + p.owner + ":" + p.sourceKind + ":" + p.sourceId;
    }
    impact = delta;
  } else if (p.kind === "resolve") {
    if (p.sourceKind !== "decision" || !["hold", "conflict"].includes(source.kind))
      throw new ValidationError("Dossier d’attente ou de contradiction requis.");
    claimKey = "resolve:" + p.sourceId;
  } else {
    if (p.sourceKind === "decision") throw new ValidationError("Source historique requise.");
    if (p.kind === "hold" && p.classification !== "unknown" || p.kind === "conflict" && p.classification !== "conflict")
      throw new ValidationError("Classification d’attente incompatible.");
    claimKey = p.kind + ":" + p.owner + ":" + p.sourceKind + ":" + p.sourceId;
  }
  if (await HistoricalDecision.exists({ claimKey }).session(session))
    throw new ConflictError("Cette contribution ou décision a déjà été traitée.");
  if (evidence && !["hold", "conflict"].includes(p.kind) && await HistoricalDecision.exists({
    evidenceClaim: [evidence.sha256, p.owner, p.sourceKind, p.sourceId].join(":")
  }).session(session)) throw new ConflictError("Justificatif déjà attribué à cette contribution.");
  const snapshotHash = data.hash;
  const proposalHash = digest({ snapshotHash, proposal: p, evidenceHash: evidence?.sha256 || null, details, delta, claimKey });
  return { claimKey, delta, details, impact, currency: base, snapshotHash, proposalHash, evidenceHash: evidence?.sha256 || null };
}
export async function previewHistorical(input: unknown) {
  const p = parse(input), { default: mongoose } = await import("mongoose");
  const session = await mongoose.startSession();
  try {
    let result: any;
    await session.withTransaction(async () => {
      const data = await historicalSnapshot(p.owner, session);
      const evaluation = await evaluate(data, p, session);
      const diagnostic = historicalDiagnostic(data, p.owner);
      result = { ...evaluation, balance: diagnostic.balance, classification: p.classification,
        proposedSignedBalance: diagnostic.balance?.modeledSigned == null || evaluation.impact === null ? null
          : signed(diagnostic.balance.modeledSigned + evaluation.impact) };
    }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
    return result;
  } finally { await session.endSession(); }
}
export async function approveHistorical(input: unknown, expectedHash: unknown, confirmation: unknown, actor: string) {
  const p = parse(input);
  if (confirmation !== "APPROUVER LA DÉCISION" || typeof expectedHash !== "string" || !/^[a-f\d]{64}$/.test(expectedHash) || !id(actor))
    throw new ValidationError("Simulation et confirmation explicites requises.");
  const requestHash = digest({ p, expectedHash, actor });
  for (const [model, fields] of [[HistoricalDecision, ["requestId", "claimKey", "evidenceClaim"]], [FinancialOpening, ["orderId"]]] as const) {
    const indexes = await model.collection.indexes();
    if (fields.some(field => !indexes.some(i => i.unique && (field !== "evidenceClaim" || i.sparse) &&
      Object.keys(i.key).length === 1 && i.key[field] === 1)))
      throw new ConflictError("Index d’intégrité absent. Préparer une migration autorisée avant toute approbation.");
  }
  return withFinancialLocks(p.owner, async session => {
    const prior: any = await HistoricalDecision.findOne({ requestId: p.requestId }).session(session).lean();
    if (prior) {
      if (prior.requestHash !== requestHash) throw new ConflictError("Référence de requête déjà utilisée.");
      return { id: String(prior._id), alreadyApproved: true };
    }
    const data = await historicalSnapshot(p.owner, session);
    const evaluation = await evaluate(data, p, session);
    if (evaluation.proposalHash !== expectedHash) throw new ConflictError("Simulation périmée. Refaire la simulation.");
    // Une modification concurrente des taux provoque un conflit de transaction.
    const fence = await Setting.updateOne({ _id: data.setting._id }, { $inc: { historicalRevision: 1 } }, { session });
    if (fence.matchedCount !== 1) throw new ConflictError("Configuration financière modifiée.");
    const decisionId = new (await import("mongoose")).Types.ObjectId();
    const approvedAt = new Date();
    if (p.kind === "opening") {
      const order = data.orders.find(o => String(o._id) === p.sourceId)!;
      const d = evaluation.details;
      await FinancialOpening.create([{ orderId: p.sourceId, vendeurId: p.owner.slice(8), currency: order.currency,
        commission: d.commission, sellerNet: d.sellerNet, baseCurrency: data.setting.baseCurrency,
        baseAmount: d.baseAmount, baseCommission: d.baseCommission, baseSellerNet: d.baseSellerNet,
        approvalHash: expectedHash, approvedBy: actor, approvedAt, historicalDecisionId: String(decisionId),
        referenceDate: order.paymentConfirmedAt || undefined, historicalVersion: "B6.1",
        historicalClassification: p.classification, historicalRate: d.rate, evidenceHash: evaluation.evidenceHash }], { session });
    }
    await HistoricalDecision.create([{ _id: decisionId, requestId: p.requestId, requestHash, claimKey: evaluation.claimKey,
      owner: p.owner, kind: p.kind, sourceKind: p.sourceKind, sourceId: p.sourceId, currency: evaluation.currency,
      delta: evaluation.delta, classification: p.classification, evidenceId: p.evidenceId, evidenceHash: evaluation.evidenceHash,
      ...(evaluation.evidenceHash && !["hold", "conflict"].includes(p.kind) ?
        { evidenceClaim: [evaluation.evidenceHash, p.owner, p.sourceKind, p.sourceId].join(":") } : {}),
      reason: p.reason, snapshotHash: evaluation.snapshotHash, actor, approvedAt, version: "B6.1",
      ...(["verified", "calculable"].includes(p.classification) ? { verifiedAt: approvedAt } : {}),
      details: evaluation.details }], { session });
    return { id: String(decisionId), alreadyApproved: false };
  });
}
export async function diagnoseHistorical(owner: string, filters: any = {}) {
  const data = await readHistoricalSnapshot(owner), report = historicalDiagnostic(data, owner);
  const limit = filters.limit === undefined ? 50 : Number(filters.limit), offset = filters.offset === undefined ? 0 : Number(filters.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 100000 ||
      (filters.currency && !["USD", "CDF", "XOF", "FCFA"].includes(filters.currency)) ||
      (filters.kind && !["order", "withdrawal", "decision", "refund", "adjustment", "fee"].includes(filters.kind)) ||
      (filters.classification && !["verified", "calculable", "estimated", "unknown", "conflict"].includes(filters.classification)))
    throw new ValidationError("Filtres invalides.");
  for (const k of ["from", "to"]) if (filters[k] && (typeof filters[k] !== "string" || !Number.isFinite(Date.parse(filters[k]))))
    throw new ValidationError("Période invalide.");
  if (filters.from && filters.to && Date.parse(filters.from) >= Date.parse(filters.to)) throw new ValidationError("Période invalide.");
  const rows = report.rows.filter(r => (!filters.currency || r.currency === filters.currency) &&
    (!filters.kind || r.sourceKind === filters.kind) && (!filters.classification || r.classification === filters.classification) &&
    (!filters.state || r.state === filters.state) && (!filters.category || r.reasons.includes(filters.category)) &&
    (!filters.from || r.date && Date.parse(r.date) >= Date.parse(filters.from)) &&
    (!filters.to || r.date && Date.parse(r.date) < Date.parse(filters.to)));
  return { ...report, rows: rows.slice(offset, offset + limit), total: rows.length, offset, limit,
    issues: report.issues.slice(0, 200), decisions: report.decisions.slice(0, 200),
    issuesTruncated: report.issues.length > 200, decisionsTruncated: report.decisions.length > 200 };
}
