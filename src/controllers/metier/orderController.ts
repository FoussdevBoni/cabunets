// controllers/orderController.ts
import { Request, Response } from "express";
import { orderService, OrderFilters } from "../../services/metier/orderService";

// Helper pour parser les filtres communs
function parseFilters(req: Request): OrderFilters {
  const {
    status, vendeurId, clientId, network, search,
    day, week, month, year, startDate, endDate,
  } = req.query;

  return {
    status: status as string,
    vendeurId: vendeurId as string,
    clientId: clientId as string,
    network: network as string,
    search: search as string,
    day: day === "true" || day === "1",
    week: week === "true" || week === "1",
    month: month === "true" || month === "1",
    year: year === "true" || year === "1",
    startDate: startDate as string,
    endDate: endDate as string,
  };
}

/**
 * 🔐 Restreint les filtres selon le rôle de l'appelant.
 * - admin   : aucun filtre imposé (voit tout)
 * - vendeur : forcé sur son propre vendeurId
 * - client  : forcé sur son propre clientId
 */
function applyRoleScope(req: Request, filters: OrderFilters): OrderFilters {
  if (req.user?.role === "vendeur") {
    return { ...filters, vendeurId: req.user.userId, clientId: undefined };
  }
  if (req.user?.role === "client") {
    return { ...filters, clientId: req.user.userId, vendeurId: undefined };
  }
  return filters;
}

// ================= CREATE =================
export const createOrder = async (req: Request, res: Response): Promise<Response> => {
  try {
    const result = await orderService.createOrder({ ...req.body, clientId: req.user?.userId }, req.get("Idempotency-Key"));
    return res.status(201).json({
      success: true,
      message: result.order?.status === "PENDING" && result.order?.paymentInitiationState !== "accepted"
        ? "Commande enregistrée ; confirmation du paiement en attente"
        : "Commande créée et paiement initialisé",
      ...result,
    });
  } catch (err: any) {
    console.error("Erreur createOrder:", err?.name || "Error");

    if (err.statusCode && err.order) {
      return res.status(err.statusCode).json({
        success: false,
        error: err.message,
        order: err.order,
        payment: err.payment,
      });
    }

    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }

    return res.status(500).json({
      error: "Erreur lors de la création de la commande ou de l'initiation du paiement",
      details: "Une erreur interne est survenue.",
    });
  }
};

// ================= LIST (pagination + filtres) =================
export const getOrders = async (req: Request, res: Response): Promise<Response> => {
  try {
    const filters = applyRoleScope(req, parseFilters(req));
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 50;

    const result = await orderService.getOrders({ ...filters, page, limit });
    return res.json(result);
  } catch (err: any) {
    console.error("getOrders error:", "Error");
    return res.status(500).json({ error: "Erreur lors de la récupération des commandes" });
  }
};

// ================= STATS =================
export const getOrdersStats = async (req: Request, res: Response): Promise<Response> => {
  try {
    const filters = applyRoleScope(req, parseFilters(req));
    const stats = await orderService.getOrdersStats(filters);
    return res.json(stats);
  } catch (err: any) {
    console.error("getOrdersStats error:", "Error");
    return res.status(500).json({ error: "Erreur lors du calcul des statistiques" });
  }
};

// ================= GET ONE =================
export const getOrderById = async (req: Request, res: Response): Promise<Response> => {
  try {
    const order = await orderService.getOrderById(req.params.id);
    const actor = req.user!;
    const isAdmin = actor.role === "admin" || !!actor.impersonatedBy;
    const isOwner = actor.role === "client" && order.clientId === actor.userId;
    const isSeller = actor.role === "vendeur" && order.vendeurId === actor.userId;
    if (!isAdmin && !isOwner && !isSeller) return res.status(403).json({ error: "Accès refusé." });
    return res.json(order);
  } catch (err: any) {
    if (err.statusCode === 404) return res.status(404).json({ error: err.message });
    return res.status(500).json({ error: "Erreur lors de la récupération de la commande" });
  }
};

// ================= UPDATE =================
export const updateOrder = async (req: Request, res: Response): Promise<Response> => {
  try {
    const order = await orderService.updateOrder(req.params.id, req.body);
    return res.json(order);
  } catch (err: any) {
    if ([400, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
    return res.status(500).json({ error: "Erreur lors de la mise à jour de la commande" });
  }
};

// ================= DELETE =================
export const deleteOrder = async (req: Request, res: Response): Promise<Response> => {
  try {
    await orderService.deleteOrder(req.params.id);
    return res.json({ message: "Commande annulée ; historique conservé" });
  } catch (err: any) {
    if ([400, 404, 409].includes(err.statusCode)) return res.status(err.statusCode).json({ error: err.message });
    return res.status(500).json({ error: "Erreur lors de la suppression de la commande" });
  }
};

// ================= DELIVER =================
export const deliverOrder = async (req: Request, res: Response): Promise<Response> => {
  try {
    if (!req.user) return res.status(401).json({ message: "Veuillez vous connecter." });
    const order = await orderService.deliverOrder(req.params.id, req.user);
    return res.status(200).json({
      success: true,
      message: "Commande marquée comme livrée avec succès",
      order,
    });
  } catch (err: any) {
    if (err.statusCode === 404) return res.status(404).json({ error: err.message });
    if (err.statusCode === 409) return res.status(409).json({ error: err.message });
    if (err.statusCode === 403) return res.status(403).json({ error: err.message });
    if (err.statusCode === 400) return res.status(400).json({ error: err.message });
    console.error("Erreur deliverOrder:", "Error");
    return res.status(500).json({ error: "Erreur lors de la mise à jour de la commande" });
  }
};

// ================= SYNC STATUS =================
export const syncOrderStatus = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { id, orderId } = req.params;
    const targetId = id || orderId;
    const result = await orderService.syncOrderStatus(targetId, req.get("X-Order-Tracking-Key"));
    const source: any = result.order;
    const order = source ? {
      id: String(source._id), _id: String(source._id), status: source.status,
      paymentInitiationState: source.paymentInitiationState,
      phoneNumber: source.phoneNumber, paymentPhone: source.paymentPhone,
      units: source.units, price: source.price, currency: source.currency,
      network: source.network, failureReason: source.failureReason,
      failureCode: source.failureCode, reversalReason: source.reversalReason,
    } : null;

    return res.json({
      status: result.order.status,
      depositExistence: result.order.depositExistence,
      depositPaymentStatus: result.depositPaymentStatus,
      order,
    });
  } catch (err: any) {
    if (err.statusCode === 404) return res.status(404).json({ error: err.message });
    if (err.statusCode === 401) return res.status(401).json({ error: err.message });
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message, order: err.order });
    }
    console.error("Erreur syncOrderStatus:", err?.name || "Error");
    return res.status(500).json({
      error: "Erreur lors de la synchronisation du statut avec Cabupay",
      details: "Une erreur interne est survenue.",
    });
  }
};

// ================= TRAIT ORDER =================
export const traitOrder = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { id, orderId } = req.params;
    const targetId = id || orderId;
    const result = await orderService.traitOrder(targetId);

    return res.json({
      status: result.order.status,
      depositExistence: result.order.depositExistence,
      depositPaymentStatus: result.depositPaymentStatus,
      order: result.order,
      payment: result.payment,
    });
  } catch (err: any) {
    if (err.statusCode === 404) return res.status(404).json({ error: err.message });
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message, order: err.order });
    }
    console.error("Erreur traitOrder:", err?.name || "Error");
    return res.status(500).json({
      error: "Erreur lors de la synchronisation du statut avec Cabupay",
      details: "Une erreur interne est survenue.",
    });
  }
};

// ================= SEND PENDING WHATSAPP =================
export const sendPendingWhatsAppMessages = async (
  req: Request,
  res: Response
): Promise<Response> => {
  try {
    const result = await orderService.sendPendingWhatsAppMessages();

    if (result.total === 0) {
      return res.status(200).json({
        success: true,
        message: "Aucune commande en attente d'envoi WhatsApp",
        total: 0,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Traitement terminé",
      total: result.total,
      sent: result.sent,
      failed: result.failed,
    });
  } catch (err: any) {
    console.error("Erreur sendPendingWhatsAppMessages:", err?.name || "Error");
    return res.status(500).json({
      success: false,
      error: "Erreur lors de l'envoi des messages",
      details: "Une erreur interne est survenue.",
    });
  }
};
