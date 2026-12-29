import { Router } from "express";
import { sendEmail } from "../../controllers/utilitaires/emailController";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { adminOnly } from "../../middlewares/adminOnly";
import { emailLimit } from "../../middlewares/operationRateLimit";

const router = Router();
router.use(authMiddleware, adminOnly);

router.post("/send", emailLimit, sendEmail);

export default router;
