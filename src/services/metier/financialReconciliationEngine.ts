import { createHash } from "crypto";
import { commercialValues, roundMoney } from "./orderFinancialValues";
import { isReserved } from "./withdrawalAccounting";
import { feeEvidenceStatus } from "./cabupayFeeEvidence";
import { financialTimeline } from "./financialReconciliationDates";
import { historicalEffectsFrom, historicalReviewEnabled } from "./historicalEffects";

export type Scope = { seller?: string; currency?: string; category?: "orders" | "withdrawals" | "balances" | "fees" | "refunds" | "historical"; from?: string; to?: string; compareGateway?: boolean };
export type Issue = { id: string; category: string; severity: "critical" | "important" | "incomplete" | "followup"; entity: string; reference?: string; expected?: number | string; observed?: number | string; difference?: number; currency?: string; sources: string[]; reliability: string; cause: string; action: string };
export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const close = (a: number, b: number) => Math.abs(a - b) < 1e-8;
const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const signed = (n: number) => Math.round(n * 100) / 100;
const gatewayId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const safeRound = (n: number): number | null => {
  try { return roundMoney(n); } catch { return null; }
};

export function compareOperationalBalance(available: number | null, expected: number | null, operational?: any, rawExpected?: number) {
  const actual = typeof operational?.available === "number" && Number.isFinite(operational.available) ? operational.available : null;
  return {
    expectedDisplay: expected, operationalAvailable: actual, operationalReserved: operational?.reserved ?? null,
    operationalDisplay: operational?.display ?? null,
    difference: available === null || actual === null ? null : signed(actual - available),
    explainedDifference: available === null || expected === null ? null : signed(expected - available),
    displayClampDifference: available === null ? null : signed(Math.max(0, available) - available),
    roundingDifference: expected === null || rawExpected === undefined ? null : Number((expected - rawExpected).toPrecision(12)),
    unexplainedDifference: expected === null || actual === null ? null : signed(actual - expected),
    reliability: available === null ? "historical_incomplete" : actual === null ? "operational_unavailable" : "same_mongodb_snapshot"
  };
}

// Pure calculation. Inputs are lean documents from one database snapshot.
export function reconcile(data: { orders: any[]; withdrawals: any[]; refunds?: any[]; adjustments?: any[]; historical?: any[]; openings: any[]; sellers: string[]; fees: any[]; setting: any; operational?: Record<string, any> }, scope: Scope) {
  const { orders, withdrawals, openings, sellers, fees, setting } = data;
  const issues: Issue[] = [];
  const add = (category: string, severity: Issue["severity"], entity: string, sources: string[], action: string, extra: Partial<Issue> = {}) => {
    const row = { category, severity, entity, sources, reliability: "internal", cause: "À confirmer par examen des pièces.", action, ...extra };
    issues.push({ ...row, id: digest([category, entity, extra.reference || ""]).slice(0, 24) });
  };
  const base = setting.baseCurrency;
  const currentRate = (currency: string) => currency === base ? 1 : setting.exchangeRates?.find((r: any) => r.currency === currency && r.isActive)?.rate;
  const byOrder = new Map(openings.map(o => [String(o.orderId), o]));
  const reviewedWithdrawals = new Map((data.historical || []).filter(d => d.kind === "withdrawal")
    .map(d => [d.sourceId, d]));
  const orderById = new Map(orders.map(o => [String(o._id), o]));
  const sellerSet = new Set(sellers);
  const references = new Map<string, { entity: string; counted: boolean }>();
  const selected = (currency: string, category: string, date?: Date | string) => {
    if (scope.currency && scope.currency !== currency) return false;
    if (scope.category && scope.category !== category && scope.category !== "balances") return false;
    if (!scope.from && !scope.to) return true;
    if (!date) return false;
    const t = new Date(date).getTime();
    return Number.isFinite(t) && (!scope.from || t >= Date.parse(scope.from)) && (!scope.to || t < Date.parse(scope.to));
  };
  const duplicate = (key: string, entity: string, source: string, counted: boolean) => {
    const previous = references.get(key);
    if (previous && previous.entity !== entity) add("duplicate_reference", previous.counted && counted ? "critical" : "important", entity, [source], "Vérifier les deux opérations auprès du prestataire.", { reference: key, observed: previous.entity });
    else references.set(key, { entity, counted });
    if (previous && !previous.counted && counted) references.set(key, { entity, counted });
  };
  const movements: any[] = [];
  const balances = new Map<string, { opening: number; sales: number; completed: number; reserved: number; modeledIncome: number; modeledCompleted: number; modeledReserved: number; incomplete: boolean; modelUnavailable: boolean; estimates: number }>();
  const balance = (id: string) => {
    if (!balances.has(id)) balances.set(id, { opening: 0, sales: 0, completed: 0, reserved: 0, modeledIncome: 0, modeledCompleted: 0, modeledReserved: 0, incomplete: false, modelUnavailable: false, estimates: 0 });
    return balances.get(id)!;
  };
  for (const id of sellers) balance(id);
  const platform = balance("cabunet");
  const modeledCommission = new Map<string, number>();
  const unreviewedOwners = new Set<string>();
  for (const o of orders) {
    const id = String(o._id), seller = String(o.vendeurId), currency = o.currency || "CDF";
    if (o.depositId) duplicate("deposit:" + o.depositId, id, "Order.depositId", ["COMPLETED", "DELIVERED"].includes(o.status));
    const inReport = selected(currency, "orders", o.paymentConfirmedAt);
    const eligible = ["COMPLETED", "DELIVERED"].includes(o.status);
    if (inReport) {
      if (eligible && (!o.depositId || !gatewayId.test(o.depositId) || o.depositPaymentStatus !== "COMPLETED"))
        add("payment_evidence_missing", "incomplete", id, ["Order"], "Vérifier la preuve du paiement.");
      if (!eligible && o.depositPaymentStatus === "COMPLETED" && !["REFUNDED", "CANCELLED"].includes(o.status))
        add("paid_not_eligible", "important", id, ["Order"], "Examiner le statut de la commande.");
      if (["REFUNDED", "CANCELLED"].includes(o.status))
        add("reversal_review", "followup", id, ["Order"], "Vérifier les effets financiers de l'annulation ou du remboursement.");
    }
    if (!eligible) {
      if (inReport) movements.push({ kind: "order", id, reference: o.depositId || null, status: o.status, paymentStatus: o.depositPaymentStatus || null, seller, currency, amount: o.price, confidence: "not_eligible", date: o.paymentConfirmedAt || null, dateBasis: "payment_confirmation",
        dateSource: "Order.paymentConfirmedAt", dateReliability: o.paymentConfirmedAt ? "local_recorded" : "unknown", exclusionReason: o.paymentConfirmedAt ? null : "financial_date_missing" });
      continue;
    }
    const opening: any = byOrder.get(id), commercial = o.commercialSnapshot, snap = opening || o.settlementSnapshot;
    if (!snap) { unreviewedOwners.add(seller); unreviewedOwners.add("cabunet"); }
    const sellerBalance = balance(seller);
    if (!sellerSet.has(seller)) {
      if (inReport) add("seller_missing", "important", id, ["Order", "User"], "Vérifier le vendeur associé.");
      continue;
    }
    if (opening && (opening.vendeurId !== seller || opening.currency !== currency)) {
      sellerBalance.incomplete = true; platform.incomplete = true;
      if (inReport) add("opening_mismatch", "important", id, ["FinancialOpening", "Order"], "Examiner la ligne d'ouverture.");
      continue;
    }
    const price = o.price;
    if (!finite(price)) {
      sellerBalance.incomplete = true; platform.incomplete = true;
      if (inReport) add("invalid_price", "important", id, ["Order"], "Vérifier le prix enregistré.");
      continue;
    }
    const commission = opening?.commission ?? commercial?.commission ?? price * setting.commissionRate / 100;
    const net = opening?.sellerNet ?? commercial?.sellerNet ?? price - commission;
    if (inReport && !opening && !commercial)
      add("commercial_history_missing", "incomplete", id, ["Order"], "Rechercher les conditions commerciales originales.");
    if (inReport && commercial) {
      try {
        const expected = commercialValues(price, currency, commercial.rate);
        if (commercial.currency !== currency || !close(commercial.commission, expected.commission) || !close(commercial.sellerNet, expected.sellerNet))
          add("commission_mismatch", "important", id, ["Order.commercialSnapshot"], "Vérifier les conditions originales.", { expected: expected.commission, observed: commercial.commission, difference: signed(commercial.commission - expected.commission), currency });
      } catch { add("commission_invalid", "important", id, ["Order.commercialSnapshot"], "Vérifier le taux enregistré."); }
    }
    let valid = !!snap && snap.baseCurrency === base && finite(snap.baseAmount) && finite(snap.baseCommission) && finite(snap.baseSellerNet) && close(snap.baseAmount, snap.baseCommission + snap.baseSellerNet);
    if (valid && opening) {
      valid = finite(opening.commission) && finite(opening.sellerNet) && close(price, opening.commission + opening.sellerNet);
      if (!valid && inReport) add("opening_amount_mismatch", "important", id, ["FinancialOpening", "Order"], "Vérifier les montants de la contribution approuvée.");
    }
    if (valid && !opening) {
      const fees = o.financialFeeSnapshot;
      const expectedCommission = fees ? Number(fees.platformNet) : commission;
      const expectedSeller = fees ? Number(fees.sellerNet) : null;
      valid = finite(snap.rate) && snap.rate > 0 && snap.currency === currency && snap.saleAmount === price &&
        finite(expectedCommission) && safeRound(expectedCommission / snap.rate) !== null &&
        close(snap.baseCommission, Math.min(snap.baseAmount, safeRound(expectedCommission / snap.rate)!)) &&
        (fees ? finite(expectedSeller) && safeRound(expectedSeller / snap.rate) !== null &&
          close(snap.baseSellerNet, safeRound(expectedSeller / snap.rate)!) :
          safeRound(price / snap.rate) !== null && close(snap.baseAmount, safeRound(price / snap.rate)!));
    }
    if (!valid || (!opening && !commercial) || (opening?.historicalClassification === "estimated")) {
      sellerBalance.incomplete = true; platform.incomplete = true;
      sellerBalance.estimates++; platform.estimates++;
      if (inReport) add("settlement_unverified", "incomplete", id, ["Order", "FinancialOpening"], "Obtenir les valeurs historiques validées.");
    }
    const rate = currentRate(currency);
    const modeled = valid ? snap : finite(rate) && rate > 0 && finite(commission) && finite(net)
      ? { baseSellerNet: net / rate, baseCommission: commission / rate } : null;
    if (modeled) {
      sellerBalance.modeledIncome += modeled.baseSellerNet;
      modeledCommission.set(seller, (modeledCommission.get(seller) || 0) + modeled.baseCommission);
    } else { sellerBalance.modelUnavailable = true; platform.modelUnavailable = true; }
    if (snap && !valid) { sellerBalance.modelUnavailable = true; platform.modelUnavailable = true; }
    if (valid && (opening || commercial)) {
      if (opening) { sellerBalance.opening += snap.baseSellerNet; platform.opening += snap.baseCommission; }
      else { sellerBalance.sales += snap.baseSellerNet; platform.sales += snap.baseCommission; }
    }
    if (inReport) movements.push({ kind: "order", id, reference: o.depositId || null, providerTransactionId: o.providerTransactionId || null,
      status: o.status, paymentStatus: o.depositPaymentStatus || null, seller, currency, amount: price,
      commissionRate: commercial?.rate ?? null, commission: opening || commercial ? commission : null, sellerNet: opening || commercial ? net : null,
      conversionRate: valid ? (opening ? opening.historicalRate ?? null : snap.rate) : null, baseCurrency: base, baseAmount: valid ? snap.baseAmount : null,
      baseCommission: valid ? snap.baseCommission : null, baseSellerNet: valid ? snap.baseSellerNet : null,
      source: opening ? "opening" : commercial ? "snapshot" : "legacy",
      confidence: opening?.historicalClassification === "estimated" ? "administrative_estimate" :
        valid && (opening || commercial) ? "recorded" : "estimated_or_unknown", date: o.paymentConfirmedAt || null, dateBasis: "payment_confirmation",
      dateSource: "Order.paymentConfirmedAt", dateReliability: o.paymentConfirmedAt ? "local_recorded" : "unknown", exclusionReason: o.paymentConfirmedAt ? null : "financial_date_missing" });
  }
  for (const line of openings) {
    if (!orderById.has(String(line.orderId))) add("orphan_opening", "important", String(line.orderId), ["FinancialOpening"], "Vérifier la commande historique.");
  }
  for (const w of withdrawals) {
    const id = String(w._id), currency = w.currency || "CDF", owner = w.type === "cabunet" ? "cabunet" : String(w.vendeurId);
    if (w.payoutId) duplicate("payout:" + w.payoutId, id, "Retrait.payoutId", w.status === "COMPLETED" || isReserved(w));
    const b = balance(owner), reserved = isReserved(w), completed = w.status === "COMPLETED";
    const inReport = selected(currency, "withdrawals", completed ? w.validatedAt : w.status === "REJECTED" ? w.rejectedAt : w.payoutInitiationAt);
    if (inReport && owner !== "cabunet" && !sellerSet.has(owner))
      add("withdrawal_owner_missing", "important", id, ["Retrait", "User"], "Vérifier le propriétaire du retrait.");
    if (inReport && completed && w.payoutId && !gatewayId.test(w.payoutId))
      add("withdrawal_reference_invalid", "incomplete", id, ["Retrait"], "Retrouver une référence Cabupay exploitable.");
    const review = reviewedWithdrawals.get(id);
    const reviewed = review?.owner === (w.type === "cabunet" ? "cabunet" : "vendeur:" + String(w.vendeurId)) &&
      review.currency === base && review.details?.currency === w.currency && review.details?.amount === w.amount;
    const s = w.financialSnapshot || (reviewed ? { ...review.details, baseCurrency: review.currency } : null);
    const valid = s && s.currency === w.currency && s.amount === w.amount && s.baseCurrency === base && finite(s.rate) && s.rate > 0 &&
      finite(s.baseAmount) && s.baseAmount > 0 && finite(w.amount) &&
      safeRound(Number(w.financialFeeSnapshot?.walletDebit ?? s.walletDebit ?? w.amount) / s.rate) !== null &&
      close(s.baseAmount, safeRound(Number(w.financialFeeSnapshot?.walletDebit ?? s.walletDebit ?? w.amount) / s.rate)!);
    if ((completed || reserved) && !valid) { unreviewedOwners.add(owner); platform.incomplete = true; unreviewedOwners.add("cabunet"); }
    if (inReport) {
      if ((completed || reserved) && !valid) add("withdrawal_snapshot_missing", "incomplete", id, ["Retrait"], "Vérifier les conditions historiques.");
      if (completed && (!w.payoutId || !w.reconciliation?.lastVerifiedAt))
        add("withdrawal_evidence_missing", "important", id, ["Retrait"], "Vérifier le résultat auprès de Cabupay.");
      if (w.reconciliation?.lastVerifiedAt &&
        ((completed && w.reconciliation.gatewayStatus === "FAILED") ||
         (w.status === "REJECTED" && w.reconciliation.gatewayStatus === "COMPLETED")))
        add("withdrawal_status_conflict", "critical", id, ["Retrait.reconciliation"], "Examiner le résultat financier vérifié.");
      if (w.status === "REJECTED" && ["starting", "unknown", "accepted"].includes(w.payoutInitiationState) && !w.reconciliation?.lastVerifiedAt)
        add("possible_early_release", "critical", id, ["Retrait"], "Vérifier si les fonds doivent rester réservés.");
      if (reserved && w.payoutInitiationState === "unknown") add("uncertain_reserved", "followup", id, ["Retrait"], "Suivre la vérification du retrait.");
      if (completed && !w.validatedAt) add("withdrawal_date_missing", "incomplete", id, ["Retrait"], "Retrouver la date de confirmation.");
      movements.push({ kind: "withdrawal", id, reference: w.payoutId || null, providerTransactionId: w.providerTransactionId || null, verifiedAt: w.reconciliation?.lastVerifiedAt || null, gatewayStatus: w.reconciliation?.gatewayStatus || null, owner, currency, amount: w.amount, status: w.status, reserved, conversionRate: valid ? s.rate : null, baseCurrency: base, baseAmount: valid ? s.baseAmount : null,
        date: completed ? w.validatedAt || null : w.status === "REJECTED" ? w.rejectedAt || null : w.payoutInitiationAt || null,
        dateBasis: completed ? "confirmation" : w.status === "REJECTED" ? "release" : "initiation",
        dateSource: completed ? "Retrait.validatedAt" : w.status === "REJECTED" ? "Retrait.rejectedAt" : "Retrait.payoutInitiationAt",
        dateReliability: (completed ? w.validatedAt : w.status === "REJECTED" ? w.rejectedAt : w.payoutInitiationAt) ? "local_recorded" : "unknown",
        exclusionReason: (completed ? w.validatedAt : w.status === "REJECTED" ? w.rejectedAt : w.payoutInitiationAt) ? null : "financial_date_missing" });
    }
    if (!completed && !reserved) continue;
    if (!valid) { b.incomplete = true; b.estimates++; }
    const rate = currentRate(currency);
    const amount = valid ? s.baseAmount : finite(w.amount) && finite(rate) && rate > 0 ? w.amount / rate : null;
    if (amount === null || (s && !valid)) b.modelUnavailable = true;
    if (amount !== null) {
      if (completed) b.modeledCompleted += amount; else b.modeledReserved += amount;
    }
    if (valid) { if (completed) b.completed += amount; else b.reserved += amount; }
    const platformFee = w.type !== "cabunet" ? w.financialFeeSnapshot?.platformFeeBase : 0;
    if (finite(platformFee) && platformFee > 0) {
      if (completed) { platform.completed += platformFee; platform.modeledCompleted += platformFee; }
      else { platform.reserved += platformFee; platform.modeledReserved += platformFee; }
    }
  }
  const refundRows: any[] = [];
  for (const r of data.refunds || []) {
    const reserved = ["APPROVED", "SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW"].includes(r.state);
    const completed = r.state === "COMPLETED";
    const valid = r.baseCurrency === base && finite(r.sellerBase) && finite(r.platformBase);
    if (reserved) {
      const sellerBalance = balance(String(r.sellerId));
      if (!valid) { sellerBalance.incomplete = true; platform.incomplete = true; }
      else {
        const sellerReserve = r.allocation?.sellerReserve ?? r.sellerBase;
        const platformReserve = r.allocation?.platformReserve ?? r.platformBase;
        sellerBalance.reserved += sellerReserve; sellerBalance.modeledReserved += sellerReserve;
        platform.reserved += platformReserve; platform.modeledReserved += platformReserve;
      }
    }
    if (selected(r.currency, "refunds", r.createdAt)) {
      refundRows.push({ id: String(r._id), orderId: r.orderId, state: r.state, amount: r.amount,
        currency: r.currency, sellerBase: valid ? r.sellerBase : null, platformBase: valid ? r.platformBase : null,
        baseCurrency: r.baseCurrency, confirmedRefundFee: r.confirmedRefundFee ?? null, reserved, completed });
      if (r.reviewRequired || r.state === "REVIEW") add("refund_conflict", "important", String(r._id), ["FinancialRefund"], "Examiner les preuves du remboursement.");
      if (["UNKNOWN", "PROCESSING"].includes(r.state)) add("refund_uncertain", "followup", String(r._id), ["FinancialRefund"], "Vérifier le statut auprès de Cabupay.");
      if (completed && r.confirmedRefundFee == null) add("refund_fee_unconfirmed", "incomplete", String(r._id), ["FinancialRefund"], "Vérifier les frais sur les pièces du prestataire.");
    }
  }
  const refundAdjustments: any[] = [];
  for (const a of data.adjustments || []) {
    const b = balance(String(a.sellerId));
    if (selected(a.currency, "refunds", a.createdAt)) refundAdjustments.push({
      refundId: a.refundId, sellerId: a.sellerId, policyId: a.policyId, currency: a.currency,
      sellerCredit: a.sellerCredit, sellerDebit: a.sellerDebit || 0, platformDebit: a.platformDebit,
      platformCredit: a.platformCredit || 0, debtInitial: a.debtInitial, recovered: a.recovered,
      pendingSellerFee: a.pendingSellerFee || 0, pendingPlatformFee: a.pendingPlatformFee || 0,
      feeConflict: !!a.feeConflict, recoveries: a.recoveries || [], date: a.createdAt || null });
    if (a.currency !== base || a.feeConflict) {
      b.incomplete = true; platform.incomplete = true;
      if (a.feeConflict && selected(a.currency, "refunds", a.createdAt))
        add("refund_fee_conflict", "critical", String(a.refundId), ["RefundAdjustment"], "Examiner les preuves de frais.");
      continue;
    }
    b.sales += a.sellerCredit; b.modeledIncome += a.sellerCredit;
    const sellerDebit = (a.sellerDebit || 0) + (a.recovered || 0);
    b.completed += sellerDebit; b.modeledCompleted += sellerDebit;
    platform.completed += a.platformDebit - (a.platformCredit || 0);
    platform.modeledCompleted += a.platformDebit - (a.platformCredit || 0);
    b.reserved += a.pendingSellerFee || 0; b.modeledReserved += a.pendingSellerFee || 0;
    platform.reserved += a.pendingPlatformFee || 0; platform.modeledReserved += a.pendingPlatformFee || 0;
  }
  const historical = new Map<string, { delta: number; blocked: boolean }>();
  for (const owner of [...sellers, "cabunet"]) {
    const effect = historicalEffectsFrom(data.historical || [], owner === "cabunet" ? owner : "vendeur:" + owner, base);
    historical.set(owner, effect);
    balance(owner).sales += effect.delta;
    if (effect.blocked && !scope.currency && !scope.from && !scope.to)
      add("historical_hold", "important", owner, ["HistoricalDecision"], "Examiner les décisions historiques en attente.");
  }
  for (const seller of sellers) {
    const b = balance(seller);
    const debt = (data.adjustments || []).filter(a => String(a.sellerId) === seller)
      .reduce((n, a) => n + Math.max(0, a.debtInitial - a.recovered), 0);
    const earmarked = Math.min(Math.max(0, b.opening + b.sales - b.completed - b.reserved), debt);
    b.reserved += earmarked; b.modeledReserved += earmarked;
  }
  platform.modeledIncome = [...modeledCommission.values()].reduce((sum, n) => sum + cents(n), 0);
  for (const [owner, effect] of historical) balance(owner).modeledIncome += effect.delta;
  const summarize = (id: string) => {
    const b = balance(id);
    const theoretical = signed(b.opening + b.sales - b.completed);
    const effect = historical.get(id);
    const blocked = !!effect?.blocked || (historicalReviewEnabled() && unreviewedOwners.has(id));
    const modeledSigned = b.modelUnavailable ? null : signed(b.modeledIncome - b.modeledCompleted - b.modeledReserved);
    const modeled = modeledSigned === null ? null : blocked ? 0 : Math.max(0, modeledSigned);
    const rawAvailable = b.opening + b.sales - b.completed - b.reserved;
    const available = signed(rawAvailable);
    if (!b.incomplete && available < 0) add("negative_balance", "critical", id, ["Order", "Retrait", "FinancialOpening"], "Examiner les mouvements avant toute correction.", { observed: available, currency: base });
    const rawExpected = blocked ? 0 : Math.max(0, id === "cabunet"
      ? [...modeledCommission.values()].reduce((sum, n) => sum + Math.round(n * 100) / 100, 0) + (effect?.delta || 0) - b.completed - b.reserved
      : rawAvailable);
    const expected = b.incomplete ? null : Math.round(rawExpected * 100) / 100;
    const comparison = compareOperationalBalance(b.incomplete ? null : available, expected, data.operational?.[id], Math.max(0, rawAvailable));
    const reservedDifference = b.incomplete || comparison.operationalReserved === null ? null : signed(comparison.operationalReserved - b.reserved);
    if (comparison.unexplainedDifference !== null && comparison.unexplainedDifference !== 0)
      add("wallet_difference", "important", id, ["walletService", "Order", "Retrait"], "Examiner l'écart inexpliqué du portefeuille opérationnel.",
        { expected: expected!, observed: comparison.operationalAvailable!, difference: comparison.unexplainedDifference, currency: base });
    if (data.operational && comparison.reliability === "operational_unavailable")
      add("wallet_unavailable", "incomplete", id, ["walletService"], "Examiner le calcul opérationnel indisponible.");
    if (reservedDifference !== null && reservedDifference !== 0)
      add("wallet_reservation_difference", "important", id, ["walletService", "Retrait"], "Examiner les réservations opérationnelles.",
        { expected: b.reserved, observed: comparison.operationalReserved!, difference: reservedDifference, currency: base });
    return { id, currency: base, opening: b.opening, sales: b.sales, completed: b.completed, reserved: b.reserved,
      theoretical: b.incomplete ? null : theoretical, available: b.incomplete ? null : available, modeledWallet: modeled,
      modeledSigned, historicalAdjustment: effect?.delta || 0, historicalBlocked: blocked,
      ...comparison, expectedReserved: b.incomplete ? null : b.reserved, reservedDifference, incomplete: b.incomplete, uncertainItems: b.estimates };
  };
  const sellerBalances = scope.category && scope.category !== "balances" || scope.currency || scope.from || scope.to ? [] : sellers.map(summarize);
  const platformBalance = !scope.seller && !scope.currency && !scope.from && !scope.to && (!scope.category || scope.category === "balances") ? summarize("cabunet") : null;
  const feeGroups = new Map<string, any[]>();
  for (const f of fees) {
    const key = f.kind + ":" + f.transactionId;
    feeGroups.set(key, [...(feeGroups.get(key) || []), f]);
  }
  const feeRows: any[] = [...feeGroups].flatMap(([key, events]) => {
    const evidence = feeEvidenceStatus(events), current = evidence.current;
    const totals = current?.totals || [];
    if (!totals.length) return selected("", "fees") ? [{ key, level: evidence.level, currency: null, amount: null }] : [];
    return totals.filter((t: any) => selected(t.currency, "fees")).map((t: any) => ({ key, level: evidence.level, currency: t.currency, amount: t.amount }));
  });
  const feeComparisons: any[] = [];
  const feeUnits = (value: unknown): bigint | null => {
    if (typeof value !== "string" || !/^-?\d{1,18}(?:\.\d{1,4})?$/.test(value)) return null;
    const negative = value.startsWith("-"), [whole, fraction = ""] = value.replace(/^-/, "").split(".");
    const n = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
    return negative ? -n : n;
  };
  for (const [kind, records, field] of [["deposit", orders, "depositId"], ["payout", withdrawals, "payoutId"]] as const) {
    for (const record of records) {
      const estimate = record.financialFeeSnapshot?.estimatedFee;
      const date = kind === "deposit" ? record.paymentConfirmedAt : record.validatedAt;
      if (!record[field] || estimate === undefined || !selected(record.currency, "fees", date)) continue;
      const key = kind + ":" + record[field], events = feeGroups.get(key) || [];
      const evidence = feeEvidenceStatus(events), totals = evidence.current?.totals || [];
      const expected = feeUnits(estimate);
      const actual = evidence.level === "confirmed" && totals.length === 1 && totals[0].currency === record.currency
        ? feeUnits(totals[0].amount) : null;
      const delta = expected !== null && actual !== null ? actual - expected : null;
      feeComparisons.push({ id: String(record._id), key, currency: record.currency, estimated: estimate,
        evidence: evidence.level, actual: actual === null ? null : totals[0].amount,
        difference: delta === null ? null : Number(delta) / 10000 });
      if (evidence.level === "conflict")
        add("fee_conflict", "important", String(record._id), ["CabupayFeeEvent"], "Examiner les preuves contradictoires.", { reference: key });
      if (delta !== null && delta !== 0n)
        add("fee_difference", "followup", String(record._id), ["CabupayFeeEvent", "financialFeeSnapshot"],
          "Soumettre l’écart à l’administration.", { reference: key, currency: record.currency,
            expected: estimate, observed: totals[0].amount, difference: Number(delta) / 10000 });
    }
  }
  for (const item of [
    ...orders.filter(o => ["COMPLETED", "DELIVERED"].includes(o.status) && o.depositId)
      .map(o => ({ key: "deposit:" + o.depositId, currency: o.currency || "CDF" })),
    ...withdrawals.filter(w => w.status === "COMPLETED" && w.payoutId)
      .map(w => ({ key: "payout:" + w.payoutId, currency: w.currency || "CDF" }))
  ]) {
    if (!feeGroups.has(item.key) && selected(item.currency, "fees"))
      feeRows.push({ key: item.key, level: "unknown", currency: null, amount: null });
  }
  const totals: Record<string, { currency: string; recordedPaid: number; eligibleSales: number; recordedCommission: number; recordedSellerNet: number; completedWithdrawals: number; reservedWithdrawals: number }> = {};
  for (const m of movements) {
    const t = totals[m.currency] ||= { currency: m.currency, recordedPaid: 0, eligibleSales: 0, recordedCommission: 0, recordedSellerNet: 0, completedWithdrawals: 0, reservedWithdrawals: 0 };
    if (!finite(m.amount)) continue;
    if (m.kind === "order") {
      if (m.paymentStatus === "COMPLETED") t.recordedPaid += m.amount;
      if (["COMPLETED", "DELIVERED"].includes(m.status)) {
        t.eligibleSales += m.amount;
        if (finite(m.commission)) t.recordedCommission += m.commission;
        if (finite(m.sellerNet)) t.recordedSellerNet += m.sellerNet;
      }
    } else if (m.status === "COMPLETED") t.completedWithdrawals += m.amount;
    else if (m.reserved) t.reservedWithdrawals += m.amount;
  }
  const period = scope.from || scope.to ? { fromInclusive: scope.from || null, toExclusive: scope.to || null,
    openingBalance: null, closingBalance: null,
    undatedEligibleOrders: orders.filter(o => ["COMPLETED", "DELIVERED"].includes(o.status) && !o.paymentConfirmedAt).length,
    undatedCompletedWithdrawals: withdrawals.filter(w => w.status === "COMPLETED" && !w.validatedAt).length,
    reason: "Les sources ne conservent pas un historique complet des réservations et libérations." } : null;
  const timeline = financialTimeline(data, scope);
  if (period) {
    for (const key of Object.keys(totals)) delete totals[key];
    for (const e of timeline.events) {
      const t = totals[e.currency] ||= { currency: e.currency, recordedPaid: 0, eligibleSales: 0, recordedCommission: 0, recordedSellerNet: 0, completedWithdrawals: 0, reservedWithdrawals: 0 };
      if (!finite(e.amount)) continue;
      if (e.kind === "payment") t.recordedPaid += e.amount;
      if (e.kind === "seller_income") t.recordedSellerNet += e.amount;
      if (e.kind === "commission") t.recordedCommission += e.amount;
      if (e.kind === "withdrawal_completed") t.completedWithdrawals += e.amount;
      if (e.kind === "reservation") t.reservedWithdrawals += e.amount;
    }
    for (const e of timeline.events.filter(e => e.kind === "payment")) {
      const order = orderById.get(e.id);
      if (order && ["COMPLETED", "DELIVERED"].includes(order.status)) totals[e.currency].eligibleSales += e.amount || 0;
    }
  }
  return { baseCurrency: base, period, totalsByCurrency: Object.values(totals), issues, movements, refunds: refundRows, refundAdjustments,
    historicalDecisions: (data.historical || []).filter(r => selected(r.currency, "historical", r.approvedAt))
      .map(r => ({ id: String(r._id), owner: r.owner, kind: r.kind, sourceKind: r.sourceKind,
      sourceId: r.sourceId, currency: r.currency, delta: r.delta, classification: r.classification, evidenceHash: r.evidenceHash, approvedAt: r.approvedAt })),
    sellerBalances, platformBalance, fees: feeRows, feeComparisons,
    financialEvents: timeline.events, temporalExclusions: timeline.exclusions,
    limitations: ["Soldes calculés sur tout l'historique courant, uniquement sans filtre de période ou devise.", "Les dates manquantes sont listées dans temporalExclusions. Les dates locales de confirmation peuvent différer de celles du prestataire.", "Les contributions d'ouverture remplacent les ventes correspondantes. Aucun ajustement non documenté n'est ajouté.", "Les comparaisons opérationnelles utilisent le même instantané MongoDB. Les valeurs historiques peuvent être incomplètes.", "Les parts estimées figées sont comptabilisées selon la politique applicable. Les écarts de frais confirmés restent soumis à examen.", "Aucun solde PawaPay ni bénéfice net n'est établi."] };
}
