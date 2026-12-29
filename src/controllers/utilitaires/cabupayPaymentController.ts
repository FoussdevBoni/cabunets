import { Request, Response } from 'express';
import { cabupayPaymentService } from '../../services/providers/cabupayPaymentService';
import { applyOrderPayment } from "../../services/metier/orderPaymentLifecycle";
import { Order } from '../../models/Order';
import mongoose from "mongoose";

/**
 * 1. Détection de l'opérateur (Correspondent) via le numéro de téléphone
 */
export const predictCorrespondent = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, error: 'Le champ phoneNumber est requis' });
    }

    const result = await cabupayPaymentService.predictCorrespondent(phoneNumber);
    return res.status(200).json(result);
  } catch (error: any) {
    console.error('[Predict Correspondent Error]:', error?.name || "Error");
    return res.status(500).json({ success: false, error: 'Impossible de déterminer l’opérateur pour le moment.' });
  }
};

/**
 * 2. Réception du Webhook envoyé par Cabupay / PawaPay (Callback)
 * Note : PawaPay n'envoie les webhooks que pour les statuts finaux (COMPLETED et FAILED).
 */
export const handleCabupayWebhook = async (req: Request, res: Response): Promise<void> => {
  try {

    // Extraction et vérification de la signature
    const payload = cabupayPaymentService.handleWebhookNotification(req.body);
    const { clientReference, depositId, status, providerTransactionId, failureReason } = payload;

    if (!["COMPLETED", "FAILED"].includes(status)) {
      res.status(400).json({ success: false, error: "Statut de paiement invalide." }); return;
    }
    if (typeof clientReference !== "string" || !mongoose.isValidObjectId(clientReference) || typeof depositId !== "string" || !depositId.trim()) {
      res.status(400).json({ success: false, error: "Référence de commande ou dépôt invalide." }); return;
    }
    const existing = await Order.findById(clientReference);
    if (!existing) { res.status(503).json({ success: false, message: "Commande introuvable" }); return; }
    if (existing.status !== "PENDING" && !(
      status === "COMPLETED" && ["COMPLETED", "DELIVERED"].includes(existing.status) ||
      status === "FAILED" && existing.status === "FAILED")) {
      res.status(409).json({ success: false, error: "Résultat contradictoire pour cette commande." }); return;
    }
    if (existing.depositId && existing.depositId !== depositId) {
      res.status(409).json({ success: false, error: "La référence du dépôt ne correspond pas à la commande." }); return;
    }
    if (payload.amount !== undefined && (!Number.isFinite(Number(payload.amount)) || Number(payload.amount) !== Number(existing.financialFeeSnapshot?.customerTotal ?? existing.price))) {
      res.status(409).json({ success: false, error: "Le montant confirmé ne correspond pas à la commande." }); return;
    }
    if (payload.currency !== undefined && String(payload.currency).toUpperCase() !== existing.currency) {
      res.status(409).json({ success: false, error: "La devise confirmée ne correspond pas à la commande." }); return;
    }
    const updated = await applyOrderPayment(clientReference, status, { depositId, providerTransactionId, failureReason });
    if (!(status === "COMPLETED" ? ["COMPLETED", "DELIVERED"].includes(updated.status) : updated.status === "FAILED")) {
      res.status(409).json({ success: false, error: "Résultat contradictoire pour cette commande." }); return;
    }
    res.status(200).json({ success: true, message: 'Notification traitée' });
  } catch (error: any) {
    const candidate = Number(error?.statusCode);
    const status = Number.isInteger(candidate) && candidate >= 400 && candidate <= 599 ? candidate : 503;
    console.error('[Cabupay Webhook Error]:', { status, errorType: error?.name || "Error" });
    const message = status >= 400 && status < 500 && error?.isOperational === true
      ? error.message
      : 'Erreur lors du traitement';
    res.status(status).json({ success: false, error: message });
  }
};

/**
 * 3. Vérification du statut d'une transaction (Appel direct par le Frontend/Mobile)
 */
export const getPaymentStatus = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { referenceOrId } = req.params;

    if (!referenceOrId) {
      return res.status(400).json({ success: false, error: 'Le paramètre referenceOrId est requis' });
    }

    const transactionData = await cabupayPaymentService.getTransactionStatus(referenceOrId);
    return res.status(200).json({ success: true, data: transactionData });
  } catch (error: any) {
    console.error('[Get Payment Status Error]:', error?.name || "Error");
    return res.status(500).json({ success: false, error: 'Impossible de récupérer le statut du paiement.' });
  }
};


/**
 * 3. Vérification du statut d'une transaction (Appel direct par le Frontend/Mobile)
 */
export const getDeposit = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { depositId } = req.params;

    if (!depositId) {
      return res.status(400).json({ success: false, error: 'Le paramètre depositId est requis' });
    }

    const deposit = await cabupayPaymentService.getDeposit(depositId);
    return res.status(200).json({ success: true, data: deposit });
  } catch (error: any) {
    console.error('[Get Deposit Error]:', error?.name || "Error");
    return res.status(500).json({ success: false, error: 'Impossible de récupérer les informations du dépôt.' });
  }
};
