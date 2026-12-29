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
  // Sales are dated by delivery when recorded, with the payment or order date
  // as a fallback for older orders. Keep each currency separate.
  const timezone = "Africa/Porto-Novo";
  const periods = await Order.aggregate([
    { $match: { status: { $in: ["COMPLETED", "DELIVERED"] }, currency: { $in: ["XOF", "FCFA", "CDF", "USD"] } } },
    { $set: {
      saleDate: { $ifNull: ["$deliveredAt", { $ifNull: ["$paymentConfirmedAt", "$createdAt"] }] },
      saleCurrency: { $cond: [{ $eq: ["$currency", "FCFA"] }, "XOF", "$currency"] },
      saleAmount: decimal("$price"),
    } },
    { $match: { $expr: { $and: [
      { $gte: ["$saleDate", { $dateSubtract: {
        startDate: { $dateTrunc: { date: "$$NOW", unit: "month", timezone } },
        unit: "month", amount: 5, timezone,
      } }] },
      { $lte: ["$saleDate", "$$NOW"] },
    ] } } },
    { $group: {
      _id: { month: { $dateToString: { date: "$saleDate", format: "%Y-%m", timezone } }, currency: "$saleCurrency" },
      orders: { $sum: 1 },
      sales: { $sum: "$saleAmount" },
      amountCount: { $sum: { $cond: [{ $ne: ["$saleAmount", null] }, 1, 0] } },
      todayOrders: { $sum: { $cond: [
        { $eq: [{ $dateTrunc: { date: "$saleDate", unit: "day", timezone } }, { $dateTrunc: { date: "$$NOW", unit: "day", timezone } }] }, 1, 0,
      ] } },
      todaySales: { $sum: { $cond: [
        { $eq: [{ $dateTrunc: { date: "$saleDate", unit: "day", timezone } }, { $dateTrunc: { date: "$$NOW", unit: "day", timezone } }] }, "$saleAmount", 0,
      ] } },
      todayAmountCount: { $sum: { $cond: [{ $and: [
        { $eq: [{ $dateTrunc: { date: "$saleDate", unit: "day", timezone } }, { $dateTrunc: { date: "$$NOW", unit: "day", timezone } }] },
        { $ne: ["$saleAmount", null] },
      ] }, 1, 0] } },
      yesterdayOrders: { $sum: { $cond: [
        { $eq: [{ $dateTrunc: { date: "$saleDate", unit: "day", timezone } }, { $dateSubtract: {
          startDate: { $dateTrunc: { date: "$$NOW", unit: "day", timezone } }, unit: "day", amount: 1, timezone,
        } }] }, 1, 0,
      ] } },
      yesterdaySales: { $sum: { $cond: [
        { $eq: [{ $dateTrunc: { date: "$saleDate", unit: "day", timezone } }, { $dateSubtract: {
          startDate: { $dateTrunc: { date: "$$NOW", unit: "day", timezone } }, unit: "day", amount: 1, timezone,
        } }] }, "$saleAmount", 0,
      ] } },
      yesterdayAmountCount: { $sum: { $cond: [{ $and: [
        { $eq: [{ $dateTrunc: { date: "$saleDate", unit: "day", timezone } }, { $dateSubtract: {
          startDate: { $dateTrunc: { date: "$$NOW", unit: "day", timezone } }, unit: "day", amount: 1, timezone,
        } }] },
        { $ne: ["$saleAmount", null] },
      ] }, 1, 0] } },
    } },
    { $sort: { "_id.month": -1, "_id.currency": 1 } },
  ], { maxTimeMS: 10000 });
  let wallet: { currency: string; available: number; reservedWithdrawals: number; reservedRefunds: number } | null = null;
  try {
    const balance = await availableForReservation("cabunet");
    wallet = { currency: balance.setting.baseCurrency, available: balance.available,
      reservedWithdrawals: balance.reservedWithdrawals, reservedRefunds: balance.reservedRefunds };
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
  }
  const observedAt = new Date();
  const currentMonth = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit",
  }).formatToParts(observedAt);
  const monthPart = (type: "year" | "month") => currentMonth.find(p => p.type === type)!.value;
  return { observedAt, currentMonth: `${monthPart("year")}-${monthPart("month")}`, wallet, periods: periods.map(p => ({
    month: String(p._id.month), currency: String(p._id.currency), orders: p.orders,
    sales: p.amountCount ? String(p.sales) : null, todayOrders: p.todayOrders,
    todaySales: p.todayAmountCount ? String(p.todaySales) : null,
    yesterdayOrders: p.yesterdayOrders, yesterdaySales: p.yesterdayAmountCount ? String(p.yesterdaySales) : null,
  })), currencies: rows.map(r => ({ currency: String(r._id), orders: r.orders,
    sales: r.saleCount ? String(r.sales) : null, salesCount: r.saleCount,
    commission: r.commissionCount ? String(r.commission) : null, commissionCount: r.commissionCount,
    estimatedFees: r.feeCount ? String(r.fee) : null, feeCount: r.feeCount,
    estimatedPlatformFees: r.platformFeeCount ? String(r.platformFee) : null, platformFeeCount: r.platformFeeCount })) };
}
