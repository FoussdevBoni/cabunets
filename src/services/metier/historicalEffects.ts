import { ClientSession } from "mongoose";
import { HistoricalDecision } from "../../models/HistoricalDecision";
import { ConflictError } from "../../utils/errors";

export const monetaryKinds = ["credit", "debit", "compensation"];
export const historicalReviewEnabled = () => process.env.HISTORICAL_FINANCE_ENABLED === "true";
export function unreviewedIncome(orders: any[], openings: Map<string, any>) {
  return orders.some(o => {
    const snap = openings.get(String(o._id)) || o.settlementSnapshot;
    return !snap || ![snap.baseAmount, snap.baseCommission, snap.baseSellerNet]
      .every(n => typeof n === "number" && Number.isFinite(n) && n >= 0) ||
      Math.abs(snap.baseAmount - snap.baseCommission - snap.baseSellerNet) > 0.011;
  });
}
export function historicalEffectsFrom(rows: any[], owner: string, base: string) {
  const relevant = rows.filter(r => r.owner === owner);
  const resolved = new Set(relevant.filter(r => r.kind === "resolve").map(r => r.sourceId));
  const blocked = relevant.some(r => ["hold", "conflict"].includes(r.kind) && !resolved.has(String(r._id)));
  let cents = 0;
  for (const row of relevant) {
    if (!monetaryKinds.includes(row.kind)) continue;
    if (row.currency !== base || !Number.isSafeInteger(Math.round(row.delta * 100)) ||
        Math.abs(row.delta * 100 - Math.round(row.delta * 100)) > 1e-7)
      throw new ConflictError("Correction historique incompatible avec la devise de base.");
    cents += Math.round(row.delta * 100);
    if (!Number.isSafeInteger(cents)) throw new ConflictError("Correction historique hors limite.");
  }
  return { delta: cents / 100, blocked };
}
export async function historicalEffects(owner: string, base: string, session?: ClientSession) {
  const rows = await HistoricalDecision.find({ owner }).select("owner kind sourceId currency delta")
    .limit(4001).session(session || null).lean();
  if (rows.length > 4000) throw new ConflictError("Registre historique trop volumineux pour ce portefeuille.");
  return historicalEffectsFrom(rows, owner, base);
}
