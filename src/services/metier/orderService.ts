import { createHash, timingSafeEqual } from "crypto";
import { cabunetsCallbackUrl } from "../../utils/cabupayAuth";
import { assertFinancialInitiationsEnabled } from "../../operations/infrastructure";
import { ValidationError, ConflictError } from "../../utils/errors";
import { applyOrderPayment } from "./orderPaymentLifecycle";
import { affiliateLifecycleService } from "./affiliateLifecycleService";
// services/metier/orderService.ts
import { Order } from "../../models/Order";
import { FinancialRefund, reservedRefundStates } from "../../models/FinancialRefund";
import { cabupayPaymentService, CreateDepositDTO } from "../providers/cabupayPaymentService";
import { getPawapayError } from "../../utils/getPawapayErrors";
import { OrderNotificationService } from "./orderNotificationService";
import { commissionService } from "./commissionService";
import { Referral } from "../../models/Referral";
import { Offre } from "../../models/Offre";
import { Vendeur } from "../../models/Vendeur";
import { commercialValues, lockFinancialBase } from "./orderFinancialValues";
import { currentFeeQuote } from "./financialFeePolicies";
import { Setting } from "../../models/Setting";

export const paymentAmount = (order: { price: number; financialFeeSnapshot?: { customerTotal?: string } }) =>
  Number(order.financialFeeSnapshot?.customerTotal ?? order.price);

async function recoverDepositReference(order: { _id: any; price: number; currency: string; financialFeeSnapshot?: { customerTotal?: string } }) {
  try {
    const response = await cabupayPaymentService.getTransactionStatus(String(order._id));
    const data = response?.data;
    if (response?.success !== true || data?.reviewRequired || data?.clientReference !== String(order._id) ||
      Number(data.amount) !== paymentAmount(order) || data.currency !== order.currency ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.depositId || "")) return undefined;
    const saved = await Order.updateOne({ _id: order._id, status: "PENDING", depositId: { $in: [null, ""] } },
      { $set: { depositId: data.depositId, depositExistence: "FOUND" }, $inc: { __v: 1 } });
    return saved.modifiedCount ? data.depositId as string : undefined;
  } catch { return undefined; }
}

// ============================================================
// TYPES
// ============================================================

export interface OrderFilters {
  status?: string;
  vendeurId?: string;
  clientId?: string;
  network?: string;
  search?: string;
  day?: boolean;
  week?: boolean;
  month?: boolean;
  year?: boolean;
  startDate?: string;
  endDate?: string;
}

export interface OrderListParams extends OrderFilters {
  page?: number;
  limit?: number;
}

export interface OrderStats {
  total: number;
  pending: number;
  completed: number;
  delivered: number;
  failed: number;
  whatsappPending: number;
  ca: number;
}

// ============================================================
// HELPERS
// ============================================================

function buildOrderQuery(filters: OrderFilters): any {
  const query: any = {};

  if (filters.status) query.status = filters.status.toUpperCase();
  if (filters.vendeurId) query.vendeurId = filters.vendeurId;
  if (filters.clientId) query.clientId = filters.clientId;
  if (filters.network) query.network = filters.network;

  if (filters.search) {
    const s = filters.search.trim();
    query.$or = [
      { depositId: { $regex: s, $options: "i" } },
      { phoneNumber: { $regex: s, $options: "i" } },
      { paymentPhone: { $regex: s, $options: "i" } },
      { vendeurName: { $regex: s, $options: "i" } },
      { vendeurPhone: { $regex: s, $options: "i" } },
      { network: { $regex: s, $options: "i" } },
    ];
  }

  const now = new Date();
  let start: Date | null = null;
  let end: Date | null = null;

  if (filters.startDate || filters.endDate) {
    if (filters.startDate) {
      start = new Date(filters.startDate);
      start.setHours(0, 0, 0, 0);
    }
    if (filters.endDate) {
      end = new Date(filters.endDate);
      end.setHours(23, 59, 59, 999);
    }
  } else if (filters.day) {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  } else if (filters.week) {
    const d = now.getDay();
    start = new Date(now);
    start.setDate(now.getDate() - d);
    start.setHours(0, 0, 0, 0);
    end = new Date(start);
    end.setDate(start.getDate() + 7);
  } else if (filters.month) {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
    end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  } else if (filters.year) {
    start = new Date(now.getFullYear(), 0, 1);
    end = new Date(now.getFullYear() + 1, 0, 1);
  }

  if (start || end) {
    query.createdAt = {};
    if (start) query.createdAt.$gte = start;
    if (end) query.createdAt.$lte = end;
  }

  return query;
}

// ============================================================
// SERVICE
// ============================================================

class OrderService {
  // ----------------------------------------------------------
  // TRIGGER COMMISSION
  // ----------------------------------------------------------
  /**
   * Déclenche la création d'une commission pour le parrain du client,
   * quand la commande passe à DELIVERED.
   *
   * Ne bloque JAMAIS le flux principal en cas d'erreur.
   */
  private async triggerCommission(order: any) {
    await affiliateLifecycleService.safelySync(String(order._id));
  }

  // ----------------------------------------------------------
  // CREATE
  // ----------------------------------------------------------
  async createOrder(body: any, requestKey?: string) {
    assertFinancialInitiationsEnabled();
    const callbackUrl = cabunetsCallbackUrl("/api/payments/cabupay-callback", process.env.CABUPAY_CALLBACK_URL);
    const { paymentPhone, correspondent, currency = "USD", country = "COD", description } = body;
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    if (requestKey !== undefined && !/^[A-Za-z0-9_-]{16,100}$/.test(requestKey))
      throw new ValidationError("Clé de commande invalide.");
    const checkoutKey = requestKey ? digest(requestKey) : undefined;
    if (checkoutKey) {
      const prior = await Order.findOne({ checkoutKey });
      if (prior) {
        const matchesPrior = String(body.offerId) === prior.offerId
          && String(body.clientId || "") === String(prior.clientId || "")
          && String(body.vendeurId || prior.vendeurId) === prior.vendeurId
          && String(body.phoneNumber || "") === prior.phoneNumber
          && String(paymentPhone || "") === String(prior.paymentPhone || "")
          && String(body.contactPhone || "") === String(prior.contactPhone || "")
          && String(currency).toUpperCase() === prior.currency
          && Number(body.price ?? body.amount) === prior.price
          && Number(body.units) === prior.units
          && body.network === prior.network
          && String(correspondent || "").trim().toUpperCase() === prior.correspondent;
        if (!matchesPrior)
          throw new ConflictError("Cette référence correspond à une autre commande. Retrouvez son suivi avant de recommencer.");
        return { order: prior, payment: null, replayed: true };
      }
    }
    if (!paymentPhone || typeof paymentPhone !== "string" || !paymentPhone.trim())
      throw new ValidationError("Le numéro de paiement est obligatoire.");
    if (!correspondent || typeof correspondent !== "string" || !correspondent.trim())
      throw new ValidationError("Le moyen de paiement est obligatoire.");
    const offer = await Offre.findById(body.offerId);
    if (!offer) throw new ValidationError("Cette offre n'est plus disponible.");
    if (body.vendeurId && String(offer.vendeurId) !== String(body.vendeurId)) throw new ValidationError("L'offre sélectionnée ne correspond pas au vendeur.");
    const vendeur = await Vendeur.findById(offer.vendeurId);
    if (!vendeur) throw new ValidationError("Ce vendeur n'est plus disponible.");
    const normalizedCurrency = String(currency).toUpperCase() as "USD" | "CDF";
    const targetAmount = normalizedCurrency === "USD" ? offer.priceUSD : normalizedCurrency === "CDF" ? offer.priceFC : NaN;
    if (!Number.isFinite(targetAmount) || targetAmount <= 0) throw new ValidationError("Devise ou prix invalide.");
    const displayedAmount = Number(body.price ?? body.amount);
    if (!Number.isFinite(displayedAmount) || Math.abs(displayedAmount - targetAmount) > 0.00001 || Number(body.units) !== offer.units || body.network !== offer.network) {
      throw new ValidationError("Cette offre a changé. Actualisez-la avant de confirmer la commande.");
    }
    const values = {
      phoneNumber: body.phoneNumber, paymentPhone, contactPhone: body.contactPhone,
      units: offer.units, price: targetAmount, currency: normalizedCurrency, country,
      network: offer.network, offerId: String(offer._id),
      vendeurId: String(offer.vendeurId), clientId: body.clientId, vendeurName: offer.vendeurName,
      vendeurPhone: vendeur.whatsappNumber, correspondent: correspondent.trim().toUpperCase(), description,
    };
    const checkoutFingerprint = digest(JSON.stringify(values));
    await Order.init(); // The unique sparse index must exist before accepting a keyed checkout.
    const replay = async () => {
      const prior = await Order.findOne({ checkoutKey }).select("+checkoutFingerprint");
      if (!prior) throw new ConflictError("Cette commande est en cours. Réessayez avec la même référence.");
      if (prior.checkoutFingerprint !== checkoutFingerprint)
        throw new ConflictError("Cette référence correspond à une autre commande. Retrouvez son suivi avant de recommencer.");
      return { order: prior, payment: null, replayed: true };
    };
    if (checkoutKey && await Order.exists({ checkoutKey })) return replay();
    const feeSetting = await Setting.getDefault();
    const quotedCommercial = commercialValues(targetAmount, normalizedCurrency, feeSetting.commissionRate);
    const financialFeeSnapshot = await currentFeeQuote({ kind: "payment", provider: "PAWAPAY", country,
      operator: values.correspondent, currency: normalizedCurrency, amount: String(targetAmount),
      commission: String(quotedCommercial.commission) });
    if ((financialFeeSnapshot?.id || undefined) !== (body.feeQuoteId || undefined))
      throw new ConflictError("Les conditions de paiement ont changé. Vérifiez le nouveau total avant de confirmer.");
    let order: any;
    try {
      const setting = await lockFinancialBase();
      const commercialSnapshot = commercialValues(targetAmount, normalizedCurrency, setting.commissionRate);
      if (commercialSnapshot.commission !== quotedCommercial.commission)
        throw new ConflictError("La commission a changé. Vérifiez les conditions du paiement.");
      order = await Order.create({ ...values, commercialSnapshot, financialFeeSnapshot: financialFeeSnapshot || undefined, status: "PENDING", checkoutKey,
        checkoutFingerprint, paymentInitiationState: "starting", whatsappSent: false,
        whatsappProcessing: false, affiliateVersion: 0 });
    } catch (error: any) {
      if (checkoutKey && error.code === 11000) return replay();
      throw error;
    }
    const dto: CreateDepositDTO = {
      appId: process.env.CABUPAY_APP_ID || "CABUNETS", clientReference: String(order._id),
      amount: financialFeeSnapshot?.customerTotal || String(targetAmount), currency, phone: paymentPhone,
      correspondent: values.correspondent, country,
      callbackUrl,
      description: description || "Achat de " + offer.units + " unités " + offer.network,
    };
    let response: any;
    try { response = await cabupayPaymentService.createDeposit(dto); }
    catch {
      await Order.updateOne({ _id: order._id, status: "PENDING" },
        { $set: { paymentInitiationState: "unknown" }, $inc: { __v: 1 } });
      return { order: await Order.findById(order._id), payment: null, initializationUncertain: true };
    }
    const data = response?.data;
    const status = data?.status?.toUpperCase() || data?.pawaResponse?.status?.toUpperCase();
    if ((status === "REJECTED" && data?.resolution === "initiation_rejected") ||
        (status === "FAILED" && data?.resolution === "provider_final")) {
      const reason = data?.pawaResponse?.failureReason || response?.message || "Paiement rejeté";
      order = await applyOrderPayment(String(order._id), "FAILED", { depositId: data?.depositId, failureReason: reason });
      // A confirmed callback wins over a late or contradictory initiation response.
      if (order.status !== "FAILED") return { order, payment: response };
      const error: any = new ValidationError(getPawapayError(reason?.failureCode) || "Paiement rejeté.");
      error.order = order; error.payment = response; throw error;
    }
    if (data?.depositId) {
      await Order.updateOne({ _id: order._id, status: "PENDING" },
        { $set: { depositId: data.depositId, depositExistence: "FOUND",
          paymentInitiationState: ["ACCEPTED", "PROCESSING", "ENQUEUED", "IN_RECONCILIATION"].includes(status || "") ? "accepted" : "unknown" },
          $inc: { __v: 1 } });
    }
    order = await Order.findById(order._id);
    // Final status is verified by the callback or an explicit status query.
    return { order, payment: response };
  }

  // ----------------------------------------------------------
  // LIST
  // ----------------------------------------------------------
  async getOrders(params: OrderListParams) {
    const { page = 1, limit = 50, ...filters } = params;

    const query = buildOrderQuery(filters);

    const pageNum = Math.max(1, page);
    const limitNum = Math.min(200, Math.max(1, limit));
    const skip = (pageNum - 1) * limitNum;

    const [data, total] = await Promise.all([
      Order.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      Order.countDocuments(query),
    ]);

    return {
      data,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
    };
  }

  // ----------------------------------------------------------
  // STATS
  // ----------------------------------------------------------
  async getOrdersStats(filters: OrderFilters): Promise<OrderStats> {
    const query = buildOrderQuery(filters);

    const [agg] = await Order.aggregate([
      { $match: query },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, 1, 0] } },
          completed: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } },
          delivered: { $sum: { $cond: [{ $eq: ["$status", "DELIVERED"] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
          whatsappPending: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$status", "COMPLETED"] },
                    { $ne: ["$whatsappSent", true] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          ca: {
            $sum: {
              $cond: [
                { $in: ["$status", ["COMPLETED", "DELIVERED"]] },
                { $toDouble: "$price" },
                0,
              ],
            },
          },
        },
      },
    ]);

    return (
      agg ?? {
        total: 0,
        pending: 0,
        completed: 0,
        delivered: 0,
        failed: 0,
        whatsappPending: 0,
        ca: 0,
      }
    );
  }

  // ----------------------------------------------------------
  // GET ONE
  // ----------------------------------------------------------
  async getOrderById(id: string) {
    const order = await Order.findById(id);
    if (!order) {
      const err: any = new Error("Commande non trouvée");
      err.statusCode = 404;
      throw err;
    }
    return order;
  }

  // ----------------------------------------------------------
  // UPDATE
  // ----------------------------------------------------------
  async updateOrder(id: string, body: any) {
    if (body.status !== undefined) {
      const error: any = new Error("Utilisez les actions de livraison, annulation ou remboursement pour changer le statut.");
      error.statusCode = 400; throw error;
    }
    const allowed = new Set(["phoneNumber", "contactPhone"]);
    if (!body || Object.keys(body).some(key => !allowed.has(key))) {
      const error: any = new Error("Les caractéristiques financières et commerciales d'une commande sont immuables.");
      error.statusCode = 400; throw error;
    }
    const order = await Order.findByIdAndUpdate(id, { $set: body }, { returnDocument: "after", runValidators: true });
    if (!order) {
      const err: any = new Error("Commande non trouvée");
      err.statusCode = 404;
      throw err;
    }
    return order;
  }

  // ----------------------------------------------------------
  // DELETE
  // ----------------------------------------------------------
  async deleteOrder(id: string) {
    const result = await affiliateLifecycleService.reverseOrder(id, "CANCELLED", "Annulation administrateur.");
    return result.order;
  }

  // ----------------------------------------------------------
  // DELIVER
  // ----------------------------------------------------------
  async deliverOrder(id: string, actor: { userId: string; role: string }) {
    const target = await Order.findById(id);
    if (target && actor.role !== "admin" &&
        !(actor.role === "vendeur" && String(target.vendeurId) === actor.userId)) {
      const error: any = new Error("Seul le vendeur de cette commande ou un administrateur peut confirmer la livraison.");
      error.statusCode = 403;
      throw error;
    }
    const order = target;
    if (!order) {
      const err: any = new Error("Commande non trouvée");
      err.statusCode = 404;
      throw err;
    }

    if (order.status === "REFUNDED" || order.refundFinancialStatus === "FULL" || order.refundSeriesActive) {
      const error: any = new Error("Un remboursement complet ou une série active empêche la livraison.");
      error.statusCode = 409;
      throw error;
    }
    // 🆕 Si déjà livrée → on ne fait rien
    if (order.status === "DELIVERED") {
      await this.triggerCommission(order);
      return order;
    }

    if (order.status !== "COMPLETED") {
      const err: any = new Error(
        `Impossible de livrer une commande avec le statut "${order.status}". Le statut doit être "COMPLETED"`
      );
      err.statusCode = 400;
      throw err;
    }

    const updated = await withFinancialLocks("vendeur:" + String(order.vendeurId), async session => {
      // L’approbation d’un remboursement utilise ce même verrou.
      const reserved = await FinancialRefund.exists({ orderId: id, state: { $in: reservedRefundStates } }).session(session);
      if (reserved) {
        throw new ConflictError("Un remboursement engagé empêche la livraison.");
      }
      return Order.findOneAndUpdate(
        { _id: id, status: "COMPLETED", refundFinancialStatus: { $ne: "FULL" }, refundSeriesActive: { $ne: true },
          ...(actor.role === "admin" ? {} : { vendeurId: actor.userId }) },
        { $set: { status: "DELIVERED", deliveredAt: new Date() }, $inc: { __v: 1 } },
        { returnDocument: "after", session }
      );
    });

    // Déclencher la commission
    if (updated) {
      await this.triggerCommission(updated);
    }

    if (!updated) {
      const current = await Order.findById(id);
      if (current?.status === "DELIVERED") {
        await this.triggerCommission(current);
        return current;
      }
      const error: any = new Error("La commande a changé. Veuillez actualiser.");
      error.statusCode = 409;
      throw error;
    }
    return updated;
  }
  // ----------------------------------------------------------
  // SYNC STATUS
  // ----------------------------------------------------------
  async syncOrderStatus(id: string, trackingKey?: string) {
    const order = await Order.findById(id).select("+checkoutKey");
    if (!order) {
      const err: any = new Error("Commande introuvable");
      err.statusCode = 404;
      throw err;
    }
    const suppliedKey = typeof trackingKey === "string" && /^[A-Za-z0-9_-]{16,100}$/.test(trackingKey)
      ? createHash("sha256").update(trackingKey).digest("hex") : "";
    const expectedKey = Buffer.from(order.checkoutKey || "");
    const actualKey = Buffer.from(suppliedKey);
    if (!expectedKey.length || !actualKey.length || expectedKey.length !== actualKey.length || !timingSafeEqual(expectedKey, actualKey)) {
      const err: any = new Error("Accès refusé à cette commande.");
      err.statusCode = 401;
      throw err;
    }
    order.checkoutKey = undefined;

    if (order.status === "COMPLETED" || ["FAILED", "DELIVERED", "CANCELLED", "REFUNDED"].includes(order.status)) {
      return { order, payment: null, depositPaymentStatus: undefined };
    }

    if (!order.depositId) {
      const recovered = await recoverDepositReference(order);
      if (recovered) order.depositId = recovered;
    }
    if (!order.depositId) {
      return { order, payment: null, depositPaymentStatus: "INITIALIZING" };
    }

    const response = await cabupayPaymentService.getDeposit(order.depositId);
    const deposit = response.data;
    if (deposit?.status !== "FOUND" && deposit?.status !== "NOT_FOUND")
      return { order, payment: deposit, depositPaymentStatus: "UNAVAILABLE" };

    if (deposit?.status === "NOT_FOUND") {
      order.depositExistence = "NOT_FOUND";
      await Order.updateOne({ _id: id, status: "PENDING" }, { $set: { depositExistence: "NOT_FOUND" }, $inc: { __v: 1 } });
      return { order: (await Order.findById(id))!, payment: deposit, depositPaymentStatus: "NOT_FOUND" };
    }

    const depositData = deposit?.data;
    const paymentStatus = typeof depositData?.status === "string" ? depositData.status.toUpperCase() : "";
    if (["COMPLETED", "FAILED"].includes(paymentStatus) &&
      (depositData.depositId !== order.depositId || Number(depositData.amount) !== paymentAmount(order) || depositData.currency !== order.currency))
      return { order, payment: null, depositPaymentStatus: "UNVERIFIED" };
    const updated = await applyOrderPayment(id, paymentStatus || "PENDING", {
      depositId: order.depositId, providerTransactionId: depositData?.providerTransactionId,
      failureReason: depositData?.failureReason,
    }, "auto");

    return { order: updated, payment: deposit, depositPaymentStatus: paymentStatus };
  }

  // ----------------------------------------------------------
  // TRAIT ORDER
  // ----------------------------------------------------------
  async traitOrder(id: string) {
    const order = await Order.findById(id);
    if (!order) {
      const err: any = new Error("Commande introuvable");
      err.statusCode = 404;
      throw err;
    }

    if (
      order.status === "COMPLETED" ||
      order.status === "FAILED" ||
      ["DELIVERED", "CANCELLED", "REFUNDED"].includes(order.status)
    ) {
      return { order, payment: null, depositPaymentStatus: undefined };
    }

    if (!order.depositId) {
      const recovered = await recoverDepositReference(order);
      if (recovered) order.depositId = recovered;
    }
    if (!order.depositId) {
      return { order, payment: null, depositPaymentStatus: "INITIALIZING" };
    }

    const response = await cabupayPaymentService.getDeposit(order.depositId);
    const deposit = response.data;
    if (deposit?.status !== "FOUND" && deposit?.status !== "NOT_FOUND")
      return { order, payment: deposit, depositPaymentStatus: "UNAVAILABLE" };

    if (deposit?.status === "NOT_FOUND") {
      order.depositExistence = "NOT_FOUND";
      await Order.updateOne({ _id: id, status: "PENDING" }, { $set: { depositExistence: "NOT_FOUND" }, $inc: { __v: 1 } });
      return { order: (await Order.findById(id))!, payment: deposit, depositPaymentStatus: "NOT_FOUND" };
    }

    const depositData = deposit?.data;
    const paymentStatus = typeof depositData?.status === "string" ? depositData.status.toUpperCase() : "";
    if (["COMPLETED", "FAILED"].includes(paymentStatus) &&
      (depositData.depositId !== order.depositId || Number(depositData.amount) !== paymentAmount(order) || depositData.currency !== order.currency))
      return { order, payment: null, depositPaymentStatus: "UNVERIFIED" };
    const updated = await applyOrderPayment(id, paymentStatus || "PENDING", {
      depositId: order.depositId, providerTransactionId: depositData?.providerTransactionId,
      failureReason: depositData?.failureReason,
    }, "manuel");

    return { order: updated, payment: deposit, depositPaymentStatus: paymentStatus };
  }

  // ----------------------------------------------------------
  // SEND PENDING WHATSAPP
  // ----------------------------------------------------------
  async sendPendingWhatsAppMessages() {
    return await OrderNotificationService.sendAllPendingWhatsAppMessages();
  }
}

export const orderService = new OrderService();
import { withFinancialLocks } from "./withdrawalReservation";
