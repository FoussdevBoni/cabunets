import { Order } from "../../models/Order";
import { availableForReservation } from "./withdrawalAccounting";
import { ConflictError } from "../../utils/errors";

// Les devises sont conservées séparément. XOF et FCFA sont deux libellés du franc CFA BCEAO.
export async function dashboardFinancialStats() {
  const decimal = (field: string) => ({ $convert: { input: field, to: "decimal", onError: null, onNull: null } });
  const sameCurrency = (field: string) => ({ $eq: [
    { $cond: [{ $eq: [field, "FCFA"] }, "XOF", field] },
    { $cond: [{ $eq: ["$currency", "FCFA"] }, "XOF", "$currency"] }
  ] });
  const rows = await Order.aggregate([
    { $match: { status: { $in: ["COMPLETED", "DELIVERED"] }, currency: { $in: ["XOF", "FCFA", "CDF", "USD"] } } },
    { $project: { currency: { $cond: [{ $eq: ["$currency", "FCFA"] }, "XOF", "$currency"] },
      sale: decimal("$price"),
      commission: { $cond: [sameCurrency("$commercialSnapshot.currency"), decimal("$commercialSnapshot.commission"), null] },
      fee: { $cond: [sameCurrency("$financialFeeSnapshot.currency"), decimal("$financialFeeSnapshot.estimatedFee"), null] },
      platformFee: { $cond: [sameCurrency("$financialFeeSnapshot.currency"), decimal("$financialFeeSnapshot.parts.platform"), null] } } },
    { $group: { _id: "$currency", orders: { $sum: 1 }, sales: { $sum: "$sale" },
      commission: { $sum: "$commission" }, commissionCount: { $sum: { $cond: [{ $ne: ["$commission", null] }, 1, 0] } },
      fee: { $sum: "$fee" }, feeCount: { $sum: { $cond: [{ $ne: ["$fee", null] }, 1, 0] } },
      platformFee: { $sum: "$platformFee" }, platformFeeCount: { $sum: { $cond: [{ $ne: ["$platformFee", null] }, 1, 0] } },
      saleCount: { $sum: { $cond: [{ $ne: ["$sale", null] }, 1, 0] } } } },
    { $sort: { _id: 1 } },
  ], { maxTimeMS: 10000 });
  let wallet: { currency: string; available: number; reservedWithdrawals: number; reservedRefunds: number } | null = null;
  try {
    const balance = await availableForReservation("cabunet");
    wallet = { currency: balance.setting.baseCurrency, available: balance.available,
      reservedWithdrawals: balance.reservedWithdrawals, reservedRefunds: balance.reservedRefunds };
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
  }
  return { observedAt: new Date(), wallet, currencies: rows.map(r => ({ currency: String(r._id), orders: r.orders,
    sales: r.saleCount ? String(r.sales) : null, salesCount: r.saleCount,
    commission: r.commissionCount ? String(r.commission) : null, commissionCount: r.commissionCount,
    estimatedFees: r.feeCount ? String(r.fee) : null, feeCount: r.feeCount,
    estimatedPlatformFees: r.platformFeeCount ? String(r.platformFee) : null, platformFeeCount: r.platformFeeCount })) };
}
