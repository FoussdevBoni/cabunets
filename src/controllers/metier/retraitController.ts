import { applyVerifiedWithdrawal } from "../../services/metier/withdrawalFinalization";
// controllers/retraitController.ts
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Retrait from '../../models/Retrait';
import { retraitService } from '../../services/metier/retraitService';
import { cabupayPayoutService } from '../../services/providers/cabupayPayoutService';
import { checkWithdrawal } from '../../services/metier/withdrawalReview';
import { IRetrait } from '../../models/Retrait';

function sellerWithdrawalView(retrait: IRetrait) {
  const review = !!retrait.reconciliation?.reviewRequired || !retrait.financialSnapshot ||
    ["unknown", "starting"].includes(retrait.payoutInitiationState || "");
  const displayState = retrait.status === "COMPLETED" ? "completed" : retrait.status === "REJECTED" ? "failed" :
    review ? "review" : retrait.status === "ACCEPTED" || retrait.payoutId ? "processing" : "approval";
  return { _id: retrait._id, id: String(retrait._id), vendeurId: retrait.vendeurId, amount: retrait.amount, currency: retrait.currency,
    type: retrait.type, methodPayment: retrait.methodPayment, status: retrait.status, displayState,
    createdAt: retrait.createdAt, updatedAt: retrait.updatedAt, soldeWalletAvant: retrait.soldeWalletAvant,
    soldeWalletApres: retrait.soldeWalletApres, soldeWalletAuMomentDemande: retrait.soldeWalletAuMomentDemande,
    soldeWalletApresPrevu: retrait.soldeWalletApresPrevu };
}

export const checkRetraitStatus = async (req: Request, res: Response): Promise<Response> => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Référence invalide." });
  try {
    const retrait = await checkWithdrawal(req.params.id);
    if (!retrait) return res.status(409).json({ success: false, message: "Consultation indisponible, déjà en cours ou référence externe absente." });
    return res.json({ success: true, reconciliation: retrait.reconciliation,
      message: "Consultation enregistrée. Un résultat vérifié peut mettre à jour le retrait existant." });
  } catch {
    return res.status(500).json({ success: false, message: "Impossible d’enregistrer la consultation." });
  }
};


export const createRetrait = async (req: Request, res: Response): Promise<Response> => {

  const currentUser = req.user

  try {
    const {
      vendeurId,
      amount,
      methodPayment,
      correspondent,
      currency
    } = req.body;

    if (!currentUser) {
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à effectué cette opération" });

    }
    if (currentUser.role !== "vendeur" && currentUser.role !== "admin") {
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à effectué cette opération" });

    }


    if (!vendeurId) {
      return res.status(400).json({ error: 'Le vendeurId est obligatoire' });
    }

    if (currentUser.role === "vendeur" && currentUser.userId !== vendeurId) {
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à effectué cette opération" });
    }
    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Le montant est obligatoire et doit être supérieur à 0' });
    }

    if (!methodPayment || !methodPayment.type || !methodPayment.number || !methodPayment.intitule) {
      return res.status(400).json({ error: 'Les informations de paiement sont obligatoires' });
    }
    if (typeof req.body.quoteId !== "string")
      return res.status(409).json({ error: "Actualisez les conditions du retrait avant de confirmer." });

    const retrait = await retraitService.createRetrait({
      vendeurId,
      vendeur: vendeurId,
      amount,
      methodPayment,
      status: 'PENDING',
      correspondent,
      currency
    }, req.body.quoteId, req.get("Idempotency-Key"), currentUser.userId, req.body.feeQuoteId);


    return res.status(201).json({
      success: true,
      message: 'Demande de retrait créée avec succès',
      retrait,
    });

  } catch (err: any) {
    console.error('❌ Erreur createRetrait:', err?.name || 'Error');
    return res.status(err.statusCode || 500).json({
      error: err.statusCode && err.isOperational === true ? err.message : 'Erreur lors de la création de la demande de retrait',
    });
  }
};

export const getRetraits = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { day, week, month, year, status, vendeurId, ...filters } = req.query;
    let query: any = { ...filters };

    if (req.user?.role === "vendeur") query.vendeurId = req.user.userId;
    else if (req.user?.role !== "admin" && !req.user?.impersonatedBy) return res.status(403).json({ error: "Accès refusé." });

    if (vendeurId && (req.user?.role === "admin" || req.user?.impersonatedBy)) {
      query.vendeurId = vendeurId;
    }

    if (status) {
      query.status = status.toString().toUpperCase();
    }

    if (day || week || month || year) {
      const now = new Date();
      let start: Date | null = null;
      let end: Date | null = null;

      if (day) {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      } else if (week) {
        const dayOfWeek = now.getDay();
        start = new Date(now);
        start.setDate(now.getDate() - dayOfWeek);
        start.setHours(0, 0, 0, 0);
        end = new Date(start);
        end.setDate(start.getDate() + 7);
      } else if (month) {
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      } else if (year) {
        start = new Date(now.getFullYear(), 0, 1);
        end = new Date(now.getFullYear() + 1, 0, 1);
      }

      if (start && end) {
        query.createdAt = { $gte: start, $lt: end };
      }
    }

    const retraits = await retraitService.getRetraits(query);
    return res.json(req.user?.role === "vendeur" && !req.user?.impersonatedBy
      ? retraits.map(sellerWithdrawalView) : retraits);
  } catch (err: any) {
    console.error('❌ Erreur getRetraits:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération des retraits' });
  }
};

export const getRetraitById = async (req: Request, res: Response): Promise<Response> => {
  try {
    const retrait = await retraitService.getRetraitById(req.params.id);
    if (!retrait) {
      return res.status(404).json({ error: 'Retrait non trouvé' });
    }
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin && (req.user?.role !== "vendeur" || String(retrait.vendeurId) !== req.user?.userId)) {
      return res.status(403).json({ error: "Accès refusé." });
    }
    return res.json(isAdmin ? retrait : sellerWithdrawalView(retrait));
  } catch (err: any) {
    console.error('❌ Erreur getRetraitById:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération du retrait' });
  }
};

export const updateRetrait = async (req: Request, res: Response): Promise<Response> => {
  try {
    const existing = await retraitService.getRetraitById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Retrait non trouvé' });
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin && (req.user?.role !== "vendeur" || String(existing.vendeurId) !== req.user?.userId || existing.status !== "PENDING")) {
      return res.status(403).json({ error: "Accès refusé." });
    }
    const { quoteId, ...adminChanges } = req.body;
    const changes = isAdmin ? adminChanges : {
      amount: req.body.amount,
      currency: req.body.currency,
      methodPayment: req.body.methodPayment,
      correspondent: req.body.correspondent,
    };
    const retrait = await retraitService.updateRetrait(req.params.id, changes, quoteId);
    if (!retrait) {
      return res.status(404).json({ error: 'Retrait non trouvé' });
    }
    return res.json(retrait);
  } catch (err: any) {
    const status = err?.statusCode || 500;
    console.error('❌ Erreur updateRetrait:', err?.name || 'Error');
    return res.status(status).json({ error: status < 500 && err?.isOperational === true ? err.message : 'Erreur lors de la mise à jour du retrait' });
  }
};

export const deleteRetrait = async (req: Request, res: Response): Promise<Response> => {
  try {
    const existing = await retraitService.getRetraitById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Retrait non trouvé' });
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin && (req.user?.role !== "vendeur" || String(existing.vendeurId) !== req.user?.userId || existing.status !== "PENDING")) {
      return res.status(403).json({ error: "Accès refusé." });
    }
    const retrait = await retraitService.deleteRetrait(req.params.id);
    if (!retrait) {
      return res.status(409).json({ error: 'Seule une demande en attente non initiée peut être supprimée.' });
    }
    return res.json({ message: 'Retrait supprimé avec succès' });
  } catch (err: any) {
    console.error('❌ Erreur deleteRetrait:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la suppression du retrait' });
  }
};

export const deleteManyRetraits = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Liste d\'IDs invalide' });
    }
    const result = await retraitService.deleteManyRetraits(ids);
    return res.status(200).json({
      message: `${result.deletedCount} demandes en attente non initiées supprimées`,
      deletedCount: result.deletedCount
    });
  } catch (err: any) {
    console.error('❌ Erreur deleteManyRetraits:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la suppression multiple' });
  }
};

export const validateRetrait = async (req: Request, res: Response): Promise<Response> => {
  try {
    const retrait = await retraitService.validateRetrait(req.params.id);
    if (!retrait) {
      return res.status(404).json({ error: 'Retrait non trouvé' });
    }
    return res.status(200).json({
      success: true,
      message: 'Retrait validé avec succès',
      retrait
    });
  } catch (err: any) {
    console.error('❌ Erreur validateRetrait:', "Error");
    return res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'Erreur lors de la validation du retrait' });
  }
};

export const rejectRetrait = async (req: Request, res: Response): Promise<Response> => {

  try {
    const { reason } = req.body;
    if (!reason) {
      return res.status(400).json({ error: 'Motif de rejet requis' });
    }
    const existing = await retraitService.getRetraitById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Retrait non trouvé' });
    const retrait = await retraitService.rejectRetrait(req.params.id, reason);
    if (!retrait) {
      return res.status(409).json({ error: 'Une demande déjà engagée ne peut pas être rejetée manuellement.' });
    }
    return res.status(200).json({
      success: true,
      message: 'Retrait rejeté avec succès',
      retrait
    });
  } catch (err: any) {
    const status = err?.statusCode || 500;
    console.error('❌ Erreur rejectRetrait:', err?.name || 'Error');
    return res.status(status).json({ error: status < 500 && err?.isOperational === true ? err.message : 'Erreur lors du rejet du retrait' });
  }
};

export const getTodayRetraits = async (req: Request, res: Response): Promise<Response> => {
  try {
    const retraits = await retraitService.getTodayRetraits();
    return res.json(retraits);
  } catch (err: any) {
    console.error('❌ Erreur getTodayRetraits:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération des retraits du jour' });
  }
};

export const getRetraitsStats = async (req: Request, res: Response): Promise<Response> => {
  try {
    const stats = await retraitService.getStats();
    return res.json(stats);
  } catch (err: any) {
    console.error('❌ Erreur getRetraitsStats:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération des statistiques' });
  }
};


export const createRetraitCabunet = async (req: Request, res: Response): Promise<Response> => {

  const currentUser = req.user

  try {
    const {
      amount,
      methodPayment,
      correspondent,
      currency
    } = req.body;

    if (!currentUser) {
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à effectué cette opération" });

    }
    if (currentUser.role !== "admin") {
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à effectué cette opération" });

    }




    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Le montant est obligatoire et doit être supérieur à 0' });
    }

    if (!methodPayment || !methodPayment.type || !methodPayment.number || !methodPayment.intitule) {
      return res.status(400).json({ error: 'Les informations de paiement sont obligatoires' });
    }

    const requestKey = req.get("Idempotency-Key");
    if (!requestKey) return res.status(409).json({ error: "Une référence de retrait est requise." });
    const retraitProcessData = await retraitService.createRetraitCabunet({
      type: 'cabunet',
      amount,
      methodPayment,
      status: 'PENDING',
      correspondent,
      currency
    }, requestKey, currentUser.userId, req.body.feeQuoteId);


    return res.status(201).json({
      success: retraitProcessData.success,
      message: retraitProcessData.success ? "Retrait initié avec succès" : "L'initiation de retrait échouée",
      data: retraitProcessData.data,
    });

  } catch (err: any) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    console.error('Erreur createRetrait:', err?.name || "Error");
    return res.status(status).json({
      error: status < 500 && err?.isOperational === true ? err.message : 'Erreur lors de l’initiation du retrait Cabunet',
    });
  }
};



export const getPayoutDirect = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { payoutId } = req.params;

    if (!payoutId) {
      return res.status(400).json({ success: false, error: 'Le paramètre payoutId est requis' });
    }

    const result = await cabupayPayoutService.getPayoutDirect(payoutId);
    return res.status(200).json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Get Payout Direct Error]:', error?.name || "Error");
    return res.status(500).json({ success: false, error: 'Impossible de récupérer les informations du payout.' });
  }
};


/**
 * 4. Récupérer un retrait
 */
export const getPayout = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { referenceOrId } = req.params;

    if (!referenceOrId) {
      return res.status(400).json({ success: false, error: 'Le paramètre referenceOrId est requis' });
    }

    const result = await cabupayPayoutService.getPayout(referenceOrId);
    return res.status(200).json({ success: true, data: result });
  } catch (error: any) {
    console.error('[Get Payout Error]:', error?.name || "Error");
    return res.status(500).json({ success: false, error: 'Impossible de récupérer les informations du retrait.' });
  }
};



/**
 * 3. Webhook pour les retraits
 */
export const handlePayoutWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    const p = req.body;
    if (!p || !["provider_final", "initiation_rejected"].includes(p.resolution) ||
      p.operation !== "payout" || p.applicationId !== (process.env.CABUPAY_APP_ID || "CABUNETS") ||
      (p.resolution === "provider_final" && (p.amountSource !== "pawapay_status_matched" ||
        p.providerStatus !== p.status || p.providerCurrency !== p.currency ||
        !/^\d{1,18}(?:\.\d{1,4})?$/.test(String(p.providerAmount)) || Number(p.providerAmount) !== Number(p.amount))) ||
      (p.resolution === "initiation_rejected" && (p.providerStatus !== "REJECTED" || p.status !== "FAILED" || p.amountSource !== "local_request"))) {
      res.status(400).json({ success: false, error: "Preuve financière invalide." }); return;
    }
    const code = await applyVerifiedWithdrawal(p);
    res.status(code).json({ success: code === 200, message: code === 200 ? "Résultat enregistré." : "Rapprochement requis." });
  } catch {
    res.status(503).json({ success: false, error: "Traitement temporairement indisponible." });
  }
};

/**
 * POST /retraits/resend-callback
 * Demander à PawaPay de renvoyer le callback d'un retrait
 */
export const resendPayoutCallback = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { payoutId } = req.body;

    if (!payoutId) {
      return res.status(400).json({ error: 'payoutId est obligatoire' });
    }

    const data = await cabupayPayoutService.resendPayoutCallback(payoutId);

    return res.status(200).json({
      success: true,
      message: 'Callback renvoyé avec succès',
      data,
    });
  } catch (err: any) {
    console.error('Erreur resendPayoutCallback:', err?.name || "Error");
    return res.status(500).json({
      error: 'Erreur lors du renvoi du callback',
    });
  }
};

