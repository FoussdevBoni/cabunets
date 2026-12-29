import { Setting, ISetting } from "../../models/Setting";
import type { FeeQuote } from "./financialFeeEngine";

// Les valeurs persistées utilisent la précision de deux décimales du portefeuille.
export function roundMoney(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value * 100 > Number.MAX_SAFE_INTEGER)
    throw new Error("Montant financier invalide.");
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function commercialValues(price: number, currency: string, rate: number) {
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new Error("Commission invalide.");
  roundMoney(price); // Vérifie le montant sans modifier le prix de l'offre.
  const commission = Math.min(price, roundMoney(price * rate / 100));
  const sellerNet = Number((price - commission).toPrecision(15));
  return { rate, commission, sellerNet, currency };
}

export function settlementValues(price: number, currency: string,
  commercial: ReturnType<typeof commercialValues>, setting: ISetting, fees?: FeeQuote | null) {
  const rate = setting.getExchangeRate(currency);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("Taux de change invalide.");
  const baseCommission = roundMoney((fees ? Number(fees.platformNet) : commercial.commission) / rate);
  const baseSellerNet = roundMoney((fees ? Number(fees.sellerNet) : commercial.sellerNet) / rate);
  const baseAmount = fees ? roundMoney(baseCommission + baseSellerNet) : roundMoney(price / rate);
  return { saleAmount: price, currency, rate, baseCurrency: setting.baseCurrency,
    baseAmount, baseCommission: Math.min(baseAmount, baseCommission),
    baseSellerNet: fees ? baseSellerNet : roundMoney(baseAmount - Math.min(baseAmount, baseCommission)) };
}

// Le verrou est posé avant la création de la première commande, y compris en cas
// de requêtes concurrentes de modification de la devise.
export async function lockFinancialBase(): Promise<ISetting> {
  const setting = await Setting.getDefault();
  return (await Setting.findOneAndUpdate({ _id: setting._id },
    { $set: { baseCurrencyLocked: true } }, { returnDocument: "after" }))!;
}
