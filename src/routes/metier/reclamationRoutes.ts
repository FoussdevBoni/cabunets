// routes/reclamationRoutes.ts
import express from 'express';
import {
  createReclamation,
  getReclamations,
  getReclamationById,
  updateReclamation,
  deleteReclamation,
  deleteManyReclamations,
  updateReclamationStatut,
  getTodayReclamations,
  getReclamationsStats,
} from '../../controllers/metier/reclamationController';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { auditLogger } from '../../middlewares/auditLogger';
import { adminOnly } from '../../middlewares/adminOnly';
import { privateReadLimit } from "../../middlewares/operationRateLimit";

const router = express.Router();

router.use(authMiddleware);
router.use((req, res, next) => req.method === "GET" ? privateReadLimit(req, res, next) : next());
router.use(auditLogger);   // ✅ une seule fois → toutes les routes auditées

// Routes spécifiques AVANT /:id
router.get('/today', getTodayReclamations);
router.get('/stats', getReclamationsStats);

router.get('/', getReclamations);
router.get('/:id', getReclamationById);

router.post('/', createReclamation);
router.post('/delete-many', adminOnly, deleteManyReclamations);

router.put('/:id', updateReclamation);
router.put('/:id/statut', adminOnly, updateReclamationStatut);

router.delete('/:id', deleteReclamation);

export default router;
