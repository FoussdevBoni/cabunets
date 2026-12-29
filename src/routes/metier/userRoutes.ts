// routes/user.routes.ts
import express from "express";
import {
  deleteUser,
  getUserById,
  getUsers,
  getUsersStats,
  verifyUser,
  toggleUserStatus,
} from "../../controllers/metier/userController";
import { updateUser } from "../../controllers/metier/authController";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";
import { auditLogger } from "../../middlewares/auditLogger";
import { privateReadLimit } from "../../middlewares/operationRateLimit";

const router = express.Router();

// 🔐 Toutes les routes sont admin-only
router.use(authMiddleware);
router.use(adminOnly);
router.use((req, res, next) => req.method === "GET" ? privateReadLimit(req, res, next) : next());

// Routes spécifiques AVANT /:id
router.get("/stats", getUsersStats);

// CRUD
router.get("/", getUsers);
router.get("/:id", getUserById);

router.put("/:id", auditLogger, updateUser);
router.patch("/:id/verify", auditLogger, verifyUser);
router.patch("/:id/toggle-status", auditLogger, toggleUserStatus);
router.delete("/:id", auditLogger, deleteUser);

export default router;
