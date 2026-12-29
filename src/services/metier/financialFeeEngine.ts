import { createHash } from "crypto";
import { validateShares, PaymentShares, WithdrawalShares } from "./transactionFees";
import { ConflictError, ValidationError } from "../../utils/errors";

export type FeeFlow = "payment" | "withdrawal";
export type Tier = { from: string; until: string | null; fixed: string; percent: string; min: string | null; max: string | null };
export type TariffRule = {
  provider: string; country: string; operator: string; currency: string; kind: FeeFlow;
  from: string; until: string | null; source: string; sourceRef: string;
  verification: "public" | "contract"; basis: "principal" | "customer_total";
  rounding: "half_up"; taxPercent: string; tiers: Tier[];
};
export type FeePolicy = {
  rules: TariffRule[];
  payment: PaymentShares | null;
  withdrawal: { shares: WithdrawalShares; mode: "A" | "B" } | null;
};
export type PolicyVersion = {
  id: string; state: "draft" | "validated" | "active" | "disabled";
  policy: FeePolicy; author: string; at: string; reason: string;
  events: { action: string; actor: string; at: string; reason: string }[];
};
export type FeeQuote = {
  version: string; rule: string; kind: FeeFlow; currency: string; principal: string;
  estimatedFee: string; parts: Record<string, string>; customerTotal?: string;
  sellerNet?: string; platformNet?: string; walletDebit?: string; transfer?: string;
  mode?: "A" | "B"; id: string;
};

// Explicitly supported accounting precisions. Other currencies require a reviewed addition.
const precision: Record<string, number> = { USD: 2, CDF: 2, XOF: 0, FCFA: 0 };
export function currencyPrecision(currency: string) {
  if (!(currency in precision)) throw new ValidationError("Devise non prise en charge.");
  return precision[currency];
}
export function units(value: string, decimals: number): bigint {
  if (typeof value !== "string" || !/^\d{1,15}(?:\.\d{1,4})?$/.test(value))
    throw new ValidationError("Montant décimal invalide.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals && /[1-9]/.test(fraction.slice(decimals)))
    throw new ValidationError("Précision monétaire invalide.");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction.slice(0, decimals).padEnd(decimals, "0")) || "0");
}
export function decimal(value: bigint, decimals: number): string {
  if (value < 0n) throw new ValidationError("Montant négatif.");
  const scale = 10n ** BigInt(decimals);
  return decimals ? String(value / scale) + "." + String(value % scale).padStart(decimals, "0") : String(value);
}
function percent(value: string) {
  const n = units(value, 4);
  if (n > 1000000n) throw new ValidationError("Pourcentage invalide.");
  return n;
}
const rounded = (a: bigint, b: bigint) => (a + b / 2n) / b;
const iso = (s: string) => typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) &&
  !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;
const fail = (message: string): never => { throw new ValidationError(message); };
export const normalizeOperator = (s: string) => String(s || "").trim().toUpperCase();
export function validatePolicy(p: FeePolicy, forActivation = false): FeePolicy {
  if (!p || !Array.isArray(p.rules) || p.rules.length > 100 || (!p.payment && !p.withdrawal))
    return fail("Configurez au moins un type de frais et ses règles.");
  if (p.payment) validateShares("payment", p.payment);
  if (p.withdrawal) {
    validateShares("withdrawal", p.withdrawal.shares);
    if (!["A", "B"].includes(p.withdrawal.mode)) fail("Mode de retrait requis.");
  }
  for (const r of p.rules) {
    if (!r || !/^[A-Z0-9_]{2,40}$/.test(r.provider) || !/^[A-Z]{3}$/.test(r.country) ||
      !/^[A-Z0-9_]{2,60}$/.test(r.operator) || !["payment", "withdrawal"].includes(r.kind) ||
      !iso(r.from) || (r.until !== null && (!iso(r.until) || r.until <= r.from)) ||
      !["principal", "customer_total"].includes(r.basis) || (r.kind === "withdrawal" && r.basis !== "principal") ||
      r.rounding !== "half_up" || !["public", "contract"].includes(r.verification) ||
      typeof r.source !== "string" || !r.source.trim() || r.source.length > 300 ||
      typeof r.sourceRef !== "string" || !r.sourceRef.trim() || r.sourceRef.length > 300 ||
      (forActivation && r.verification !== "contract")) fail("Règle, source ou vérification tarifaire invalide.");
    const d = currencyPrecision(r.currency);
    percent(r.taxPercent);
    if (!Array.isArray(r.tiers) || !r.tiers.length || r.tiers.length > 30) fail("Tranches requises.");
    let next: string | null = "0";
    for (const t of r.tiers) {
      if (next === null || units(t.from, d) !== units(next, d)) fail("Tranches discontinues ou chevauchantes.");
      const low = units(t.from, d), high = t.until === null ? null : units(t.until, d);
      if (high !== null && high <= low) fail("Limites de tranche invalides.");
      units(t.fixed, d); percent(t.percent);
      const min = t.min === null ? null : units(t.min, d), max = t.max === null ? null : units(t.max, d);
      if (min !== null && max !== null && min > max) fail("Minimum supérieur au maximum.");
      next = t.until;
    }
    if (next !== null) fail("La dernière tranche doit être sans limite supérieure.");
    // A decreasing boundary makes the inverse withdrawal calculation ambiguous.
    for (let i = 1; i < r.tiers.length; i++) {
      const boundary = units(r.tiers[i].from, d);
      if (feeAt(r, boundary, d) < feeAt(r, boundary - 1n, d))
        fail("Les frais ne peuvent pas décroître à une frontière de tranche.");
    }
  }
  for (let i = 0; i < p.rules.length; i++) for (const b of p.rules.slice(i + 1)) {
    const a = p.rules[i];
    if (a.provider === b.provider && a.country === b.country && a.operator === b.operator &&
      a.currency === b.currency && a.kind === b.kind && (!a.until || b.from < a.until) && (!b.until || a.from < b.until))
      fail("Périodes tarifaires incompatibles ou chevauchantes.");
  }
  if (forActivation && ((p.payment && !p.rules.some(r => r.kind === "payment")) ||
    (p.withdrawal && !p.rules.some(r => r.kind === "withdrawal")))) fail("Tarif vérifié manquant pour un flux activé.");
  return p;
}
function feeAt(rule: TariffRule, base: bigint, d: number) {
  const t = rule.tiers.find(t => base >= units(t.from, d) && (t.until === null || base < units(t.until, d)));
  if (!t) return fail("Tranche tarifaire absente.");
  let fee = units(t.fixed, d) + rounded(base * percent(t.percent), 1000000n);
  if (t.min !== null && fee < units(t.min, d)) fee = units(t.min, d);
  if (t.max !== null && fee > units(t.max, d)) fee = units(t.max, d);
  return fee + rounded(fee * percent(rule.taxPercent), 1000000n);
}
function split(fee: bigint, shares: Record<string, number>) {
  const parts = Object.entries(shares).map(([key, n], index) => {
    const product = fee * BigInt(Math.round(n * 100));
    return { key, index, amount: product / 10000n, rem: product % 10000n };
  });
  let remaining = fee - parts.reduce((sum, p) => sum + p.amount, 0n);
  for (const p of [...parts].sort((a, b) => a.rem === b.rem ? a.index - b.index : a.rem > b.rem ? -1 : 1))
    if (remaining-- > 0n) p.amount++;
  return Object.fromEntries(parts.map(p => [p.key, p.amount])) as Record<string, bigint>;
}
export function quoteFees(v: PolicyVersion | null, input: {
  kind: FeeFlow; provider: string; country: string; operator: string; currency: string;
  amount: string; commission?: string; owner?: "vendeur" | "cabunet"; at?: string;
}): FeeQuote | null {
  if (!v) return null;
  if (!input || !["payment", "withdrawal"].includes(input.kind) ||
    !/^[A-Z0-9_]{2,40}$/.test(input.provider) || !/^[A-Z]{3}$/.test(input.country) ||
    !/^[A-Z0-9_]{2,60}$/.test(input.operator) || !input.currency ||
    (input.kind === "payment" && input.commission === undefined) ||
    (input.kind === "withdrawal" && !["vendeur", "cabunet"].includes(input.owner || "")) ||
    (input.at !== undefined && !iso(input.at))) return fail("Conditions de simulation invalides.");
  const p = v.policy, at = input.at || new Date().toISOString();
  if (input.kind === "payment" ? !p.payment : !p.withdrawal) return null;
  const matches = p.rules.filter(r => r.kind === input.kind && r.provider === input.provider &&
    r.country === input.country && r.operator === normalizeOperator(input.operator) && r.currency === input.currency &&
    r.from <= at && (!r.until || at < r.until));
  if (matches.length !== 1) throw new ConflictError("Tarif applicable absent, expiré ou contradictoire. Contactez l’administration.");
  const r = matches[0], d = currencyPrecision(input.currency), principal = units(input.amount, d);
  if (principal <= 0n) return fail("Montant positif requis.");
  let fee = feeAt(r, principal, d);
  let parts: Record<string, bigint>, result: Partial<FeeQuote>;
  if (input.kind === "payment") {
    const shares = p.payment!;
    if (r.basis === "customer_total") {
      let converged = false;
      for (let i = 0; i < 1000; i++) {
        const next = feeAt(r, principal + split(fee, shares).client, d);
        if (next === fee) { converged = true; break; }
        fee = next;
      }
      if (!converged) return fail("Base de calcul non résolue avec cet arrondi.");
    }
    parts = split(fee, shares);
    const commission = units(input.commission || "0", d);
    if (commission + parts.seller > principal) return fail("Les frais dépassent le revenu vendeur.");
    if (parts.platform > commission) return fail("Les frais Cabunets dépassent la commission disponible.");
    result = { customerTotal: decimal(principal + parts.client, d),
      sellerNet: decimal(principal - commission - parts.seller, d),
      // The platform may subsidize fees. Preserve the signed net separately in accounting.
      platformNet: commission >= parts.platform ? decimal(commission - parts.platform, d) : "-" + decimal(parts.platform - commission, d) };
  } else {
    const w = p.withdrawal!, shares = input.owner === "cabunet" ? { seller: 0, platform: 100 } : w.shares;
    const charged = (f: bigint) => input.owner === "cabunet" ? f : split(f, shares).seller;
    let transfer = principal;
    if (w.mode === "B") {
      // Find an exact transfer whose debit equals the requested amount.
      let lo = 0n, hi = principal, found = false;
      while (lo <= hi) {
        const mid = (lo + hi) / 2n;
        const f = feeAt(r, mid, d), debit = mid + charged(f);
        if (debit === principal) { transfer = mid; fee = f; found = true; break; }
        if (debit < principal) lo = mid + 1n; else hi = mid - 1n;
      }
      if (!found) return fail("Montant incompatible avec les frais et arrondis.");
    }
    fee = feeAt(r, transfer, d); parts = split(fee, shares);
    const debit = transfer + charged(fee);
    if (transfer <= 0n) return fail("Montant transférable insuffisant.");
    result = { mode: w.mode, walletDebit: decimal(debit, d), transfer: decimal(transfer, d) };
  }
  const quote = { version: v.id, rule: createHash("sha256").update(JSON.stringify(r)).digest("hex"),
    kind: input.kind, currency: input.currency, principal: decimal(principal, d), estimatedFee: decimal(fee, d),
    parts: Object.fromEntries(Object.entries(parts).map(([k, n]) => [k, decimal(n, d)])), ...result };
  return { ...quote, id: createHash("sha256").update(JSON.stringify([quote, input.provider, input.country,
    normalizeOperator(input.operator), input.owner || ""])).digest("hex") };
}
