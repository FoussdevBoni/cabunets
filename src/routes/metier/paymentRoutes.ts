import { Router } from 'express';
import { cabupayCallbackAuth } from '../../middlewares/cabupayCallbackAuth';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { adminOnly } from '../../middlewares/adminOnly';
import { inboxSummary, inboxCases, inboxDetails, retryInbox } from "../../controllers/utilitaires/cabupayInboxController";
import { CabupayFeeEvent, feeEvidenceStatus } from "../../services/metier/cabupayFeeEvidence";
import { 
  handleCabupayWebhook, 
  getPaymentStatus, 
  predictCorrespondent, 
  getDeposit
} from '../../controllers/utilitaires/cabupayPaymentController';

const router = Router();
router.get("/cabupay-fees/:kind/:id", authMiddleware, adminOnly, async (req, res) => {
  if (!["deposit", "payout"].includes(req.params.kind) || !/^[a-f0-9-]{36}$/i.test(req.params.id)) return res.sendStatus(400);
  try {
    const data = await CabupayFeeEvent.find({ kind: req.params.kind, transactionId: req.params.id })
      .select("_id payload state reason receivedAt").sort({ receivedAt: 1 }).limit(101).lean();
    res.setHeader("Cache-Control", "no-store");
    return res.json({ success: true, status: data.length > 100 ? { level: "review", current: null } : feeEvidenceStatus(data),
      data: data.slice(0, 100), truncated: data.length > 100 });
  } catch { return res.sendStatus(503); }
});
router.get("/cabupay-inbox/summary", authMiddleware, adminOnly, inboxSummary);
router.get("/cabupay-inbox", authMiddleware, adminOnly, inboxCases);
router.get("/cabupay-inbox/:id", authMiddleware, adminOnly, inboxDetails);
router.post("/cabupay-inbox/:id/retry", authMiddleware, adminOnly, retryInbox);

// Détection de l'opérateur (Mobile Money)
router.post('/predict-correspondent', predictCorrespondent);

// Webhook / Callback Cabupay
router.post('/cabupay-callback', cabupayCallbackAuth, handleCabupayWebhook);

// Vérification du statut d'un paiement
router.get('/payment-status/:referenceOrId', authMiddleware, adminOnly, getPaymentStatus);
router.get('/deposit/:depositId', authMiddleware, adminOnly, getDeposit);


export default router;
