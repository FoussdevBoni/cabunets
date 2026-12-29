// routes/retraitRoutes.ts
import express from 'express';
import { cabupayCallbackAuth } from '../../middlewares/cabupayCallbackAuth';
import {
  createRetrait,
  getRetraits,
  getRetraitById,
  updateRetrait,
  deleteRetrait,
  deleteManyRetraits,
  validateRetrait,
  rejectRetrait,
  getTodayRetraits,
  getRetraitsStats,
  createRetraitCabunet,
  handlePayoutWebhook,
  resendPayoutCallback,
  getPayout,
  getPayoutDirect,
  checkRetraitStatus,
} from '../../controllers/metier/retraitController';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { auditLogger } from '../../middlewares/auditLogger';
import { adminOnly } from '../../middlewares/adminOnly';
import { withdrawalDiagnostics } from "../../services/metier/withdrawalWorker";
import { initiationLimit } from "../../middlewares/operationRateLimit";
import { withdrawalFeeQuote } from "../../services/metier/financialFeeQuotes";
import { activePolicy } from "../../services/metier/financialFeePolicies";
import { availableForReservation } from "../../services/metier/withdrawalAccounting";

const router = express.Router();

// 🔓 Webhook public (PAS d'auth, PAS d'audit user)
router.post('/cabupay-callback', cabupayCallbackAuth, handlePayoutWebhook);

// 🔐 Tout le reste est protégé + audité
router.use(authMiddleware);
router.use(auditLogger);

// Routes spécifiques d'abord
router.post("/fee-quote", initiationLimit, async (req, res) => {
  const { owner, vendeurId, currency, correspondent } = req.body;
  if (!req.user || !["admin", "vendeur"].includes(req.user.role) ||
    (owner === "cabunet" && req.user.role !== "admin") ||
    (owner !== "cabunet" && (!/^[a-f0-9]{24}$/i.test(String(vendeurId)) ||
      (req.user.role === "vendeur" && req.user.userId !== vendeurId)))) return res.sendStatus(403);
  const amount = Number(req.body.amount || 0);
  if (!["USD", "CDF"].includes(currency) || !Number.isFinite(amount) || amount < 0)
    return res.status(400).json({ message: "Montant ou devise invalide." });
  try {
    if (!(await activePolicy())?.policy.withdrawal) {
      res.setHeader("Cache-Control", "no-store");
      return res.json({ quote: null });
    }
    const balance = await availableForReservation(owner === "cabunet" ? "cabunet" : "vendeur:" + vendeurId);
    const available = Math.floor((balance.setting.convertFromBase(balance.available, currency) + 1e-8) * 100) / 100;
    const result = await withdrawalFeeQuote({ amount, currency, correspondent,
      owner: owner === "cabunet" ? "cabunet" : "vendeur", available });
    res.setHeader("Cache-Control", "no-store");
    return res.json(result);
  } catch (e: any) { return res.status(e.statusCode || 503).json({ message: e.isOperational ? e.message : "Devis indisponible." }); }
});
router.get('/diagnostics', adminOnly, async (req, res) => {
  const after = req.query.after;
  if (after !== undefined && (typeof after !== "string" || !/^[a-f0-9]{24}$/i.test(after))) return res.sendStatus(400);
  try { res.setHeader("Cache-Control", "no-store"); return res.json(await withdrawalDiagnostics(after as string | undefined)); }
  catch { return res.sendStatus(503); }
});
router.get('/today', adminOnly, getTodayRetraits);
router.get('/stats', adminOnly, getRetraitsStats);
router.get('/payout/direct/:payoutId', adminOnly, getPayoutDirect);
router.get('/payout/:referenceOrId', adminOnly, getPayout);

router.get('/', getRetraits);

router.post('/', initiationLimit, createRetrait);
router.post('/resend-callback', adminOnly, resendPayoutCallback);
router.post('/:id/check-status', adminOnly, checkRetraitStatus);
router.post('/retirer-commission', adminOnly, initiationLimit, createRetraitCabunet);
router.post('/delete-many', adminOnly, deleteManyRetraits);

router.get('/:id', getRetraitById);
router.put('/:id', updateRetrait);
router.put('/:id/validate', adminOnly, validateRetrait);
router.put('/:id/reject', adminOnly, rejectRetrait);
router.delete('/:id', deleteRetrait);

export default router;
