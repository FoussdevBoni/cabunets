// routes/stats.routes.ts
import express from "express";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";
import { auditLogger } from "../../middlewares/auditLogger";
import { dashboardFinancialStats } from "../../services/metier/dashboardFinancialStats";
import {
  getAdminOverview,
  getVendeurOverview,
} from "../../controllers/metier/statsController";

const router = express.Router();

router.get("/admin-financial", authMiddleware, adminOnly, auditLogger, async (_req, res) => {
  try { return res.json(await dashboardFinancialStats()); }
  catch { return res.status(503).json({ message: "Indicateurs financiers temporairement indisponibles." }); }
});

// 🔐 Admin uniquement
router.get(
  "/admin-overview",
  authMiddleware,
  adminOnly,
  auditLogger,
  getAdminOverview
);

// 🔐 Vendeur connecté (impersonation-safe via req.user.userId)
router.get(
  "/vendeur-overview",
  authMiddleware,
  auditLogger,
  getVendeurOverview
);

export default router;
