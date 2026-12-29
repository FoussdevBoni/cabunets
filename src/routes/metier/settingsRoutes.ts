// routes/settingsRoutes.ts
import express from "express";
import {
  getSettings,
  updateCommission,
  updateExchangeRate,
  updateDefaultCurrency,
  updateWithdrawalLimits
} from "../../controllers/metier/settingsController";

import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";
import { getFeeDrafts, saveFeeDraft } from "../../controllers/metier/transactionFeeController";
import { readPolicies, changePolicies } from "../../services/metier/financialFeePolicies";
import { quoteFees, validatePolicy } from "../../services/metier/financialFeeEngine";
import { feeMonitoring } from "../../services/metier/financialFeeMonitoring";
const router = express.Router();
router.get("/fee-monitoring", authMiddleware, adminOnly, async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    return res.json(await feeMonitoring(String(req.query.kind || ""), req.query.before as string | undefined));
  } catch (e: any) { return res.status(e.statusCode || 503).json({ message: e.isOperational ? e.message : "Suivi indisponible." }); }
});
router.get("/fee-policies", authMiddleware, adminOnly, async (_req, res) => {
  try { res.setHeader("Cache-Control", "no-store"); return res.json(await readPolicies()); }
  catch { return res.status(503).json({ message: "Configuration indisponible." }); }
});
router.post("/fee-policies", authMiddleware, adminOnly, async (req, res) => {
  try {
    const actor = String(req.user?.impersonatedBy?.adminId || req.user?.userId || "");
    return res.json(await changePolicies(req.body, actor));
  } catch (e: any) { return res.status(e.statusCode || 503).json({ message: e.isOperational ? e.message : "Configuration indisponible." }); }
});
router.post("/fee-policies/simulate", authMiddleware, adminOnly, async (req, res) => {
  try {
    const store = await readPolicies(), version = store.versions.find(v => v.id === req.body.id);
    if (!version) return res.status(404).json({ message: "Version introuvable." });
    validatePolicy(version.policy);
    return res.json({ quote: quoteFees(version, req.body.input) });
  } catch (e: any) { return res.status(e.statusCode || 400).json({ message: e.isOperational ? e.message : "Simulation invalide." }); }
});
router.get("/transaction-fees", authMiddleware, adminOnly, getFeeDrafts);
router.use((req, res, next) => req.method === "GET" ? next() : authMiddleware(req, res, () => adminOnly(req, res, next)));

router.get("/", getSettings);
router.put("/commission", updateCommission);
router.put("/rates", updateExchangeRate);
router.put("/currency", updateDefaultCurrency);
router.put("/limits", updateWithdrawalLimits);
router.put("/transaction-fees", saveFeeDraft);

export default router;
