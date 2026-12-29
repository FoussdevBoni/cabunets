import { Offre } from "../../models/Offre";
import { Setting } from "../../models/Setting";
import { commercialValues } from "./orderFinancialValues";
import { activePolicy } from "./financialFeePolicies";
import { currencyPrecision, decimal, quoteFees, units } from "./financialFeeEngine";
import { ValidationError } from "../../utils/errors";

export async function paymentFeeQuote(offerId: string, currency: string, correspondent: string, country = "COD") {
  const version = await activePolicy();
  if (!version?.policy.payment) return null;
  if (!["USD", "CDF"].includes(currency) || !/^[a-f0-9]{24}$/i.test(offerId) ||
    !/^[A-Z0-9_]{2,60}$/.test(correspondent) || !/^[A-Z]{3}$/.test(country))
    throw new ValidationError("Conditions de paiement invalides.");
  const offer = await Offre.findById(offerId).select("priceUSD priceFC").lean();
  if (!offer) throw new ValidationError("Offre indisponible.");
  const price = currency === "USD" ? offer.priceUSD : offer.priceFC;
  if (!Number.isFinite(price) || price <= 0) throw new ValidationError("Prix invalide.");
  const setting = await Setting.findOne();
  if (!setting) throw new ValidationError("Paramètres financiers absents.");
  const commercial = commercialValues(price, currency, setting.commissionRate);
  return quoteFees(version, { kind: "payment", provider: "PAWAPAY", country, operator: correspondent,
    currency, amount: String(price), commission: String(commercial.commission) });
}

export async function withdrawalFeeQuote(input: {
  amount: number; currency: string; correspondent?: string; owner: "vendeur" | "cabunet"; available?: number;
}) {
  const version = await activePolicy();
  if (!version?.policy.withdrawal) return { quote: null, maxRetirable: input.available };
  const operator = String(input.correspondent || "").toUpperCase();
  if (!/^[A-Z0-9_]{2,60}$/.test(operator)) throw new ValidationError("Opérateur de retrait requis.");
  const d = currencyPrecision(input.currency), at = new Date().toISOString();
  const get = (amount: string) => quoteFees(version, { kind: "withdrawal", provider: "PAWAPAY",
    country: "COD", operator, currency: input.currency, amount, owner: input.owner, at })!;
  const quote = input.amount > 0 ? get(String(input.amount)) : null;
  let maxRetirable: number | undefined;
  if (input.available !== undefined) {
    const cap = units(String(input.available), d);
    let low = 1n, high = cap, best = 0n;
    // Search transferable amounts using mode A, then express the debit in the selected mode.
    const mode = version.policy.withdrawal.mode;
    const transferVersion = { ...version, policy: { ...version.policy,
      withdrawal: { ...version.policy.withdrawal, mode: "A" as const } } };
    const debitFor = (n: bigint) => units(quoteFees(transferVersion, { kind: "withdrawal",
      provider: "PAWAPAY", country: "COD", operator, currency: input.currency,
      amount: decimal(n, d), owner: input.owner, at })!.walletDebit!, d);
    while (low <= high) {
      const mid = (low + high) / 2n;
      const debit = debitFor(mid);
      if (debit <= cap) { best = mode === "A" ? mid : debit; low = mid + 1n; } else high = mid - 1n;
    }
    maxRetirable = Number(decimal(best, d));
  }
  return { quote, maxRetirable };
}
