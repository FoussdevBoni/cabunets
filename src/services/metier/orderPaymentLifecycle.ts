import { Order } from "../../models/Order";
import { OrderNotificationService } from "./orderNotificationService";
import { NotFoundError } from "../../utils/errors";
import { lockFinancialBase, settlementValues } from "./orderFinancialValues";
import { withFinancialLocks } from "./withdrawalReservation";

// Only a pending payment can be transitioned. All writers increment the document
// version so financial transactions using optimistic concurrency still detect races.
export async function applyOrderPayment(orderId: string, status: string, details: {
  depositId?: string; providerTransactionId?: string; failureReason?: any;
} = {}, mode: "auto" | "manuel" = "auto") {
  const normalized = status?.toUpperCase();
  const fields: Record<string, any> = { depositExistence: "FOUND" };
  let sellerId: string | undefined;
  if (details.depositId) fields.depositId = details.depositId;
  if (normalized === "COMPLETED" || normalized === "FAILED") {
    fields.status = normalized;
    fields.depositPaymentStatus = normalized;
    fields.paymentInitiationState = "accepted";
  }
  if (normalized === "COMPLETED") {
    // Date de confirmation locale, écrite uniquement lors de la transition PENDING.
    fields.paymentConfirmedAt = new Date();
    const pending = await Order.findOne({ _id: orderId, status: "PENDING" });
    if (pending) sellerId = String(pending.vendeurId);
    if (pending?.commercialSnapshot) {
      const setting = await lockFinancialBase();
      fields.settlementSnapshot = settlementValues(pending.price, pending.currency, pending.commercialSnapshot, setting, pending.financialFeeSnapshot);
    }
  }
  if (details.providerTransactionId) fields.providerTransactionId = details.providerTransactionId;
  if (normalized === "FAILED") {
    const failure = details.failureReason;
    fields.failureReason = typeof failure === "string" ? failure : failure?.failureMessage || "Paiement échoué";
    if (failure?.failureCode) fields.failureCode = failure.failureCode;
  }
  const transition = (session?: import("mongoose").ClientSession) => Order.findOneAndUpdate({ _id: orderId, status: "PENDING" },
    { $set: fields, $inc: { __v: 1 } }, { returnDocument: "after", ...(session ? { session } : {}) });
  if (normalized === "COMPLETED" && sellerId) await withFinancialLocks("vendeur:" + sellerId, session => transition(session));
  else await transition();
  let order = await Order.findById(orderId);
  if (!order) throw new NotFoundError("Commande introuvable.");
  if (normalized === "COMPLETED" && ["COMPLETED", "DELIVERED"].includes(order.status)) {
    await OrderNotificationService.sendWhatsAppNotification(order, mode);
    order = (await Order.findById(orderId))!;
  }
  return order;
}
