import express from 'express';
import { deleteVendeur, getVendeurById, getVendeurs, updateVendeur } from '../../controllers/metier/vendeurController';
import { authMiddleware } from '../../middlewares/authMiddleware';



import { accountOwner } from "../../middlewares/accountOwner";
const router = express.Router();

// Routes pour les Companie
router.get('/',  getVendeurs);
router.get('/:id', (req, res, next) => req.headers.authorization ? authMiddleware(req, res, next) : next(), getVendeurById);

const sellerOnly: express.RequestHandler = (req, res, next) => {
  if (req.user?.role === "admin" || req.user?.role === "vendeur") return next();
  return res.status(403).json({ message: "Accès refusé." });
};
router.put('/:id',authMiddleware, accountOwner, sellerOnly, updateVendeur);
router.delete('/:id',authMiddleware, accountOwner, sellerOnly, deleteVendeur);

export default router;
