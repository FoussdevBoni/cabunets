import { ConflictError } from "../../utils/errors";
import { roundMoney } from "./orderFinancialValues";
import { allocateFees } from "./transactionFees";

const equal = (a: number, b: number) => Math.abs(a - b) < 0.000001;
const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const fail = (): never => { throw new ConflictError("Répartition des frais initiaux non vérifiée."); };

// Only the frozen B4 quote and independently confirmed total are used.
// Unknown provider restitution is never credited to either wallet.
export function refundAllocation(order: any, policy: any, confirmedFee: string) {
  const fee = Number(confirmedFee), q = order.financialFeeSnapshot, s = order.settlementSnapshot;
  if (!valid(fee) || !s || !valid(s.rate) || s.rate === 0) return fail();
  if (policy.originalFees === "verified_zero" && fee !== 0) return fail();
  if (!["verified_zero", "platform_covers", "split"].includes(policy.originalFees)) return fail();
  if (!q) {
    if (fee !== 0) return fail();
    return { paid: order.price, initialFee: 0, clientFee: 0, sellerFee: 0, platformFee: 0,
      feeBase: 0, sellerFeeBase: 0, restitution: "unknown" };
  }
  const client = Number(q.parts?.client), seller = Number(q.parts?.seller), platform = Number(q.parts?.platform);
  const commission = order.commercialSnapshot?.commission;
  if (q.kind !== "payment" || q.currency !== order.currency || ![client, seller, platform].every(valid) ||
      !equal(client + seller + platform, fee) || !equal(Number(q.estimatedFee), fee) ||
      !equal(Number(q.principal), order.price) || !equal(Number(q.customerTotal), order.price + client) ||
      !valid(commission) || !equal(Number(q.sellerNet), order.price - commission - seller) ||
      !equal(Number(q.platformNet), commission - platform) ||
      !valid(Number(q.sellerNet)) || !equal(roundMoney(Number(q.sellerNet) / s.rate), s.baseSellerNet) ||
      !valid(Number(q.platformNet)) || !equal(roundMoney(Number(q.platformNet) / s.rate), s.baseCommission))
    return fail();
  return { paid: Number(q.customerTotal), initialFee: fee, clientFee: client, sellerFee: seller,
    platformFee: platform, feeBase: roundMoney(fee / s.rate), sellerFeeBase: roundMoney(seller / s.rate),
    restitution: "unknown" };
}

export function refundFunding(sellerBase: number, platformBase: number, feeBase: number,
  sellerAvailable: number, platformAvailable: number, policy: string) {
  if (![sellerBase, platformBase, feeBase, sellerAvailable, platformAvailable].every(valid))
    throw new ConflictError("Montants de financement invalides.");
  const sellerReserve = Math.min(sellerBase, sellerAvailable);
  const deficit = roundMoney(sellerBase - sellerReserve);
  if (deficit > 0 && !["platform_advance", "platform_loss"].includes(policy))
    throw new ConflictError("Fonds vendeur insuffisants.");
  const platformReserve = roundMoney(platformBase + feeBase + deficit);
  if (platformAvailable < platformReserve) throw new ConflictError("Fonds plateforme insuffisants.");
  return { sellerReserve, platformReserve, deficit, debt: policy === "platform_advance" ? deficit : 0 };
}

export function refundFeePlan(order: any, policy: any) {
  if (policy.refundFees === "verified_zero") return { amount: "0", sellerBase: 0, platformBase: 0 };
  const amount = policy.refundFeeSchedule?.[order.currency];
  if (policy.refundFees !== "contract_fixed" || typeof amount !== "string" ||
      !/^\d{1,12}(?:\.\d{1,2})?$/.test(amount) || !valid(order.settlementSnapshot?.rate) ||
      order.settlementSnapshot.rate <= 0)
    throw new ConflictError("Tarif contractuel du remboursement non vérifié pour cette devise.");
  const parts = allocateFees("withdrawal", Number(amount), policy.refundFeeShares);
  const rate = order.settlementSnapshot.rate;
  const total = roundMoney(Number(amount) / rate);
  const sellerBase = Math.min(total, roundMoney(parts.seller / rate));
  return { amount, sellerBase, platformBase: roundMoney(total - sellerBase) };
}

export function initialFeeParts(feeBase: number, policy: any) {
  if (policy.originalFees !== "split") return { seller: 0, platform: feeBase };
  return allocateFees("withdrawal", feeBase, { seller: policy.originalFeeSellerPercent,
    platform: 100 - policy.originalFeeSellerPercent }) as { seller: number; platform: number };
}
