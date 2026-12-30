// routes/walletRoutes.ts
import express from "express";
import {
  getWallet,
  checkRetrait,
  getAllWallets,
  getWalletsPage,
  getCabunetWallet,
  getPawaPayBalances,
  getPawaPayBalancesByCountry,
  getPawaPayBalanceByCurrency,
} from "../../controllers/metier/walletController";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";

const router = express.Router();
router.use(authMiddleware);

// ✅ Routes spécifiques d'abord
router.get("/all", adminOnly, getAllWallets);
router.get("/page", adminOnly, getWalletsPage);
router.get("/cabunet", adminOnly, getCabunetWallet);

// ✅ Soldes PawaPay
router.get("/pawapay/balances", adminOnly, getPawaPayBalances);
router.get("/pawapay/balances/:country", adminOnly, getPawaPayBalancesByCountry);
router.get("/pawapay/balances/:country/:currency", adminOnly, getPawaPayBalanceByCurrency);

// ✅ Route dynamique après
router.get("/:vendeurId", (req, res, next) => {
  if (req.user?.role === "admin" || req.user?.impersonatedBy || req.user?.role === "vendeur" && req.user.userId === req.params.vendeurId) return next();
  return res.status(403).json({ message: "Accès refusé." });
}, getWallet);
router.post("/:vendeurId/check-retrait", (req, res, next) => {
  if (req.user?.role === "admin" || req.user?.impersonatedBy || req.user?.role === "vendeur" && req.user.userId === req.params.vendeurId) return next();
  return res.status(403).json({ message: "Accès refusé." });
}, checkRetrait);

export default router;
