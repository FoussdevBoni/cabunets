export interface WithdrawalQuote {
  currency: string;
  quoteId: string;
  maxRetirable: number;
  baseCurrency: string;
  rate: number;
}

export function withdrawalAmountError(raw: string, currency: string, quote: WithdrawalQuote | null): string | null {
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) return "Le montant est obligatoire et doit être supérieur à 0.";
  if (!Number.isSafeInteger(Math.round(amount * 100)) || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-7)
    return "Le montant doit comporter au maximum deux décimales.";
  if (!quote || quote.currency !== currency) return "Vérifiez les conditions du retrait avant de confirmer.";
  if (amount > quote.maxRetirable) return `Solde insuffisant. Maximum : ${quote.maxRetirable} ${currency}`;
  return null;
}
