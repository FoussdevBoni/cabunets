import { Order } from "../../models/Order";
import Retrait from "../../models/Retrait";
import { CabupayFeeEvent, feeEvidenceStatus } from "./cabupayFeeEvidence";
import { currencyPrecision, decimal, units } from "./financialFeeEngine";
import { ValidationError } from "../../utils/errors";

export async function feeMonitoring(kind: string, before?: string) {
  if (!["deposit", "payout"].includes(kind) || (before && !/^[a-f0-9]{24}$/i.test(before)))
    throw new ValidationError("Filtre invalide.");
  const filter = before ? { _id: { $lt: before } } : {};
  const rows: any[] = kind === "deposit"
    ? await Order.find({ ...filter, depositId: { $exists: true } }).select("_id depositId currency financialFeeSnapshot").sort({ _id: -1 }).limit(51).lean()
    : await Retrait.find({ ...filter, payoutId: { $exists: true } }).select("_id payoutId currency financialFeeSnapshot").sort({ _id: -1 }).limit(51).lean();
  const page = rows.slice(0, 50);
  const events = await CabupayFeeEvent.find({ kind, reference: { $in: page.map(r => String(r._id)) } })
    .select("_id reference state payload").limit(5001).lean();
  if (events.length > 5000) throw new ValidationError("Trop de preuves pour cette page.");
  const items = page.map(r => {
    const evidence = feeEvidenceStatus(events.filter(e => e.reference === String(r._id)));
    const estimated = r.financialFeeSnapshot?.estimatedFee ?? null;
    const totals: { currency: string; amount: string }[] = evidence.current?.totals || [];
    const actual = evidence.level === "confirmed" && totals.length === 1 && totals[0].currency === r.currency ? totals[0].amount : null;
    let difference: string | null = null;
    if (estimated !== null && actual !== null) {
      const d = Math.max(currencyPrecision(r.currency), 4), delta = units(actual, d) - units(estimated, d);
      difference = (delta < 0n ? "-" : "") + decimal(delta < 0n ? -delta : delta, d);
    }
    return { id: String(r._id), currency: r.currency, version: r.financialFeeSnapshot?.version || null,
      estimated, evidence: evidence.level, actual, difference, review: evidence.level === "conflict" ||
        (difference !== null && Number(difference) !== 0) };
  });
  return { items, next: rows.length > 50 ? String(page[page.length - 1]._id) : null };
}
