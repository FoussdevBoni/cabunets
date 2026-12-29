// Draft policy calculations only. No provider tariff or active policy is implied.
export type PaymentShares = { client: number; seller: number; platform: number };
export type WithdrawalShares = { seller: number; platform: number };
export type FeeKind = "payment" | "withdrawal";

function basisPoints(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100 ||
      Math.abs(value * 100 - Math.round(value * 100)) > 1e-7)
    throw new Error("Chaque part doit être comprise entre 0 et 100, avec deux décimales au maximum.");
  return Math.round(value * 100);
}

export function validateShares(kind: FeeKind, input: unknown): PaymentShares | WithdrawalShares {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Répartition invalide.");
  const keys = kind === "payment" ? ["client", "seller", "platform"] as const : ["seller", "platform"] as const;
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).length !== keys.length || keys.some(k => !(k in raw))) throw new Error("Parts manquantes ou inconnues.");
  const values = keys.map(k => basisPoints(raw[k]));
  if (values.reduce((a, b) => a + b, 0) !== 10000) throw new Error("La somme des parts doit être égale à 100 %.");
  return Object.fromEntries(keys.map((k, i) => [k, values[i] / 100])) as PaymentShares | WithdrawalShares;
}

function minor(value: number): number {
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100)) ||
      Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) throw new Error("Montant invalide.");
  return Math.round(value * 100);
}

// Largest remainder, in the fixed key order for ties. All arithmetic is in minor units.
export function allocateFees(kind: FeeKind, fee: number, shares: unknown): Record<string, number> {
  const valid = validateShares(kind, shares);
  const entries = Object.entries(valid).map(([key, value], index) => {
    const product = BigInt(minor(fee)) * BigInt(basisPoints(value));
    return { key, index, amount: Number(product / 10000n), remainder: product % 10000n };
  });
  let remaining = minor(fee) - entries.reduce((sum, e) => sum + e.amount, 0);
  for (const entry of [...entries].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)) {
    if (remaining-- > 0) entry.amount++;
  }
  return Object.fromEntries(entries.map(e => [e.key, e.amount / 100]));
}

export function simulatePayment(price: number, commission: number, fee: number, shares: PaymentShares) {
  const p = minor(price), c = minor(commission);
  const parts = allocateFees("payment", fee, shares);
  const sellerNet = p - c - minor(parts.seller);
  const customerTotal = p + minor(parts.client);
  if (sellerNet < 0 || !Number.isSafeInteger(customerTotal)) throw new Error("Montants incompatibles.");
  return { parts, customerTotal: customerTotal / 100, sellerNet: sellerNet / 100,
    platformAfterFees: (c - minor(parts.platform)) / 100 };
}

export function simulateWithdrawal(amount: number, fee: number, shares: WithdrawalShares, option: "A" | "B") {
  if (option !== "A" && option !== "B") throw new Error("Arbitrage requis.");
  const parts = allocateFees("withdrawal", fee, shares);
  const debit = minor(amount) + (option === "A" ? minor(parts.seller) : 0);
  const received = minor(amount) - (option === "B" ? minor(parts.seller) : 0);
  if (received < 0 || !Number.isSafeInteger(debit)) throw new Error("Montants incompatibles.");
  return { parts, walletDebit: debit / 100, received: received / 100 };
}

// A missing provider charge is unknown. This function never allocates a difference.
export function compareFeeEvidence(estimated: number | null, actual: number | null) {
  if (estimated === null || actual === null) return { difference: null, reviewRequired: true };
  const difference = minor(actual) - minor(estimated);
  return { difference: difference / 100, reviewRequired: difference !== 0 };
}
