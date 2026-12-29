// routes/admin.routes.ts
import express from "express";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";
import { auditLogger } from "../../middlewares/auditLogger";
import { operationalSnapshot } from "../../operations/diagnostics";
import {
  manageUser,
  stopManaging,
  getManagedUser,
} from "../../controllers/metier/adminController";

const router = express.Router();

// Toutes les routes admin sont protégées + auditées
router.use(authMiddleware);
router.use(auditLogger);

router.get("/operations/health", async (req, res) => {
  if (req.user?.role !== "admin" || req.user.impersonatedBy) return res.sendStatus(403);
  res.setHeader("Cache-Control", "no-store");
  try { return res.json(await operationalSnapshot()); }
  catch { return res.status(503).json({ message: "Diagnostic indisponible." }); }
});

// ⚠️ adminOnly doit autoriser un admin EN impersonation (pour pouvoir stop)
router.post("/manage/stop" ,adminOnly, stopManaging);  
router.post("/manage/:userId", adminOnly, manageUser);
router.get("/manage/current", getManagedUser);

export default router;
