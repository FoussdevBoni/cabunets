import type { Scope } from "./financialReconciliationEngine";

// Dates locales des transitions enregistrées. Aucune date de remplacement.
export function financialTimeline(data: { orders: any[]; withdrawals: any[]; refunds?: any[]; historical?: any[]; openings: any[]; fees: any[] }, scope: Scope) {
  const events: any[] = [], exclusions: any[] = [];
  const openings = new Map(data.openings.map(o => [String(o.orderId), o]));
  const wanted = (category: string, currency: string) =>
    (!scope.currency || scope.currency === currency) && (!scope.category || scope.category === "balances" || scope.category === category);
  const add = (kind: string, category: string, id: string, currency: string, amount: number | null, raw: unknown, source: string) => {
    if (!wanted(category, currency)) return;
    const time = raw instanceof Date ? raw.getTime() : typeof raw === "string" ? Date.parse(raw) : NaN;
    if (!Number.isFinite(time)) {
      exclusions.push({ kind, id, currency, dateSource: source, reason: "financial_date_missing", reliability: "unknown" });
      return;
    }
    if ((scope.from && time < Date.parse(scope.from)) || (scope.to && time >= Date.parse(scope.to))) return;
    events.push({ kind, id, currency, amount, date: new Date(time).toISOString(), dateSource: source,
      reliability: "local_recorded", ...(amount === null ? { amountStatus: "unknown" } : {}) });
  };
  for (const o of data.orders) {
    const id = String(o._id), currency = o.currency || "CDF", opening = openings.get(id);
    if (o.depositPaymentStatus === "COMPLETED" || o.paymentConfirmedAt || ["COMPLETED", "DELIVERED"].includes(o.status)) {
      add("payment", "orders", id, currency, o.price, o.paymentConfirmedAt, "Order.paymentConfirmedAt");
    }
    if (["COMPLETED", "DELIVERED"].includes(o.status)) {
      const financial = opening || o.commercialSnapshot;
      add("seller_income", "orders", id, currency, financial?.sellerNet ?? null, o.paymentConfirmedAt, "Order.paymentConfirmedAt");
      add("commission", "orders", id, currency, financial?.commission ?? null, o.paymentConfirmedAt, "Order.paymentConfirmedAt");
    }
    if (o.deliveredAt || o.status === "DELIVERED")
      add("delivery", "orders", id, currency, null, o.deliveredAt, "Order.deliveredAt");
  }
  for (const w of data.withdrawals) {
    const id = String(w._id), currency = w.currency || "CDF";
      const engaged = !!w.payoutInitiationAt || !!w.payoutId || ["starting", "unknown", "accepted"].includes(w.payoutInitiationState) || w.status === "ACCEPTED" || (w.status === "PENDING" && !w.financialSnapshot);
    if (engaged) add("reservation", "withdrawals", id, currency, w.amount, w.payoutInitiationAt, "Retrait.payoutInitiationAt");
    if (w.status === "COMPLETED") add("withdrawal_completed", "withdrawals", id, currency, w.amount, w.validatedAt, "Retrait.validatedAt");
    if (w.status === "REJECTED" && engaged) add("reservation_release", "withdrawals", id, currency, w.amount, w.rejectedAt, "Retrait.rejectedAt");
  }
  for (const r of data.refunds || []) {
    for (const h of r.history || []) {
      const kind = ({ APPROVED: "refund_reservation", COMPLETED: "refund_completed", FAILED: "refund_release", REJECTED: "refund_release" } as Record<string, string>)[h.state];
      if (kind) add(kind, "refunds", String(r._id), r.currency, Number(r.amount), h.at, "FinancialRefund.history.at");
    }
  }
  for (const d of data.historical || []) {
    const amount = ["credit", "debit", "compensation"].includes(d.kind) ? d.delta : null;
    add("historical_" + d.kind, "historical", String(d._id), d.currency, amount, d.approvedAt, "HistoricalDecision.approvedAt");
  }
  // observedAt est une date d'observation de pièce, sans date d'effet financier unitaire.
  const feeKeys = new Set<string>();
  for (const f of data.fees) {
    const key = f.kind + ":" + f.transactionId;
    if (feeKeys.has(key)) continue;
    feeKeys.add(key);
    const currencies: string[] = [...new Set<string>((f.payload?.totals || []).map((t: any) => t.currency).filter(Boolean))];
    for (const currency of currencies.length ? currencies : [f.payload?.principalCurrency || ""]) {
      const before = exclusions.length;
      add("fee", "fees", key, currency, null, undefined, "CabupayFeeEvent.document_period");
      if (exclusions.length > before) exclusions[exclusions.length - 1].documentPeriod = {
        start: f.payload?.periodStart || null, end: f.payload?.periodEnd || null
      };
    }
  }
  return { events, exclusions };
}
