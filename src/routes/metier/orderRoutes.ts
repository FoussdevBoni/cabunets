// routes/orderRoutes.ts
import express from "express";
import {
  createOrder, deleteOrder, deliverOrder, getOrderById, getOrders,
  sendPendingWhatsAppMessages, syncOrderStatus, traitOrder, updateOrder,
  getOrdersStats,  // 🆕
} from "../../controllers/metier/orderController";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";
import { auditLogger } from "../../middlewares/auditLogger";
import { getDeposit } from "../../controllers/utilitaires/cabupayPaymentController";
import { anonymousOrderGlobalLimit, initiationLimit, privateReadLimit } from "../../middlewares/operationRateLimit";
import { paymentFeeQuote } from "../../services/metier/financialFeeQuotes";

const router = express.Router();

// 🔓 Routes publiques
router.post("/fee-quote", anonymousOrderGlobalLimit, async (req, res) => {
  try {
    const quote = await paymentFeeQuote(String(req.body.offerId || ""), String(req.body.currency || ""),
      String(req.body.correspondent || ""), String(req.body.country || "COD"));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ quote });
  } catch (e: any) { return res.status(e.statusCode || 503).json({ message: e.statusCode ? e.message : "Devis indisponible." }); }
});
router.post("/", (req, res, next) => req.headers.authorization ? authMiddleware(req, res, next) : anonymousOrderGlobalLimit(req, res, next), initiationLimit, createOrder);

// 🔐 Routes spécifiques AVANT /:id
router.get("/stats", authMiddleware, privateReadLimit, getOrdersStats); // 🆕
router.get("/sync-status/:orderId", syncOrderStatus);
router.get("/whatsapp/send-pending", authMiddleware, adminOnly, sendPendingWhatsAppMessages);

// 🔐 Routes protégées + auditées
router.get("/trait-order/:orderId", authMiddleware, adminOnly, auditLogger, traitOrder);
router.get("/deposit/:depositId", authMiddleware, adminOnly, auditLogger, getDeposit);
router.get("/deliver-order/:id", authMiddleware, auditLogger, deliverOrder);

// CRUD
router.get("/", authMiddleware, privateReadLimit, getOrders);
router.get("/:id", authMiddleware, getOrderById);       // ⚠️ en dernier
router.put("/:id", authMiddleware, adminOnly, auditLogger, updateOrder);
router.delete("/:id", authMiddleware, adminOnly, auditLogger, deleteOrder);

export default router;
