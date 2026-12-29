import { currencyPrecision, decimal, units } from "./financialFeeEngine";
import { ConflictError, ValidationError } from "../../utils/errors";

export type RefundSeriesEntry = { reference: string; amount: string;
  state: "COMPLETED" | "FAILED" | "REJECTED" | "APPROVED" | "PROCESSING" | "UNKNOWN" | "REVIEW" };

// Planning only. The caller must persist and lock the series before any transmission.
// No public execution route is enabled until both stores support multiple operations.
export function planRefundSeries(input: { currency: string; paid: string; requested: string;
  sellerBase: string; platformBase: string; entries: RefundSeriesEntry[] }) {
  const precision = currencyPrecision(input.currency), paid = units(input.paid, precision);
  const requested = units(input.requested, precision);
  if (paid <= 0n || requested <= 0n || !Array.isArray(input.entries)) throw new ValidationError("Montant invalide.");
  const seen = new Set<string>();
  let completed = 0n;
  for (const entry of input.entries) {
    if (!entry.reference || seen.has(entry.reference)) throw new ConflictError("Référence répétée.");
    seen.add(entry.reference);
    const amount = units(entry.amount, precision);
    if (amount <= 0n) throw new ValidationError("Montant historique invalide.");
    if (["APPROVED", "PROCESSING", "UNKNOWN", "REVIEW"].includes(entry.state))
      throw new ConflictError("Un remboursement est déjà engagé ou incertain.");
    if (entry.state === "COMPLETED") completed += amount;
    else if (!["FAILED", "REJECTED"].includes(entry.state)) throw new ConflictError("État historique inconnu.");
  }
  if (completed + requested > paid) throw new ConflictError("Montant cumulé supérieur au paiement.");
  const share = (base: string) => {
    const n = units(base, 2);
    const cumulative = (amount: bigint) => (n * amount + paid / 2n) / paid;
    return decimal(cumulative(completed + requested) - cumulative(completed), 2);
  };
  return { completed: decimal(completed, precision), remaining: decimal(paid - completed - requested, precision),
    sellerBase: share(input.sellerBase), platformBase: share(input.platformBase),
    final: completed + requested === paid };
}
