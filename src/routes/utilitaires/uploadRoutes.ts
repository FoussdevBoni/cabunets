// routes/uploadRoutes.ts
import express, { Router } from 'express';
import multer from 'multer';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { uploadFile, deleteFile, uploadMultipleFiles, getPrivateAttachmentUrl } from '../../controllers/utilitaires/uploadController';
import { uploadLimit, privateReadLimit, uploadConcurrency, uploadWork } from "../../middlewares/operationRateLimit";
import { boundedUploadStorage, uploadBodyDeadline } from "../../middlewares/boundedUploadStorage";

const router: Router = express.Router();

const upload = multer({ 
  storage: boundedUploadStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10, fields: 8, parts: 18, fieldSize: 16 * 1024 }
});

// Upload simple (existant)
router.get("/private-url", authMiddleware, privateReadLimit, getPrivateAttachmentUrl);
router.post('/', authMiddleware, uploadLimit, uploadBodyDeadline, uploadConcurrency, upload.single('file'), uploadWork(uploadFile));

// Upload multiple avec streaming pour la progression
router.post('/multiple', authMiddleware, uploadLimit, uploadBodyDeadline, uploadConcurrency, upload.array('files', 10), uploadWork(uploadMultipleFiles));

// Suppression
router.delete('/', authMiddleware, deleteFile);

router.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (error instanceof multer.MulterError) return res.status(400).json({ message: "Fichier ou requête invalide." });
  next(error);
});

export default router;
