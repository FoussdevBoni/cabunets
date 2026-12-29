import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs/promises';
import { 
  uploadStorageConfig, 
  uploadFile, 
  uploadFiles, 
  listFiles 
} from '../../controllers/utilitaires/fileController';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { adminOnly } from '../../middlewares/adminOnly';
import { allowedFileExtensions, validateFileContent } from '../../utils/uploadValidation';
import { uploadLimit, uploadConcurrency } from "../../middlewares/operationRateLimit";

const router = express.Router();
const allowedExtensions: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'application/pdf': ['.pdf'],
};
const upload = multer({
  storage: multer.diskStorage(uploadStorageConfig),
  limits: { fileSize: 10 * 1024 * 1024, files: 10, fields: 8, parts: 18 },
  fileFilter: (_req, file, callback) => {
    const extensions = allowedFileExtensions(file.mimetype) || allowedExtensions[file.mimetype];
    if (!extensions || !extensions.includes(path.extname(file.originalname).toLowerCase())) {
      return callback(new Error('Type de fichier non autorisé.'));
    }
    callback(null, true);
  },
});

const validateUploadedContent: express.RequestHandler = async (req, res, next) => {
  const files = [
    ...(req.file ? [req.file] : []),
    ...(Array.isArray(req.files) ? req.files : []),
  ];
  try {
    for (const file of files) {
      const content = await fs.readFile(file.path);
      if (!validateFileContent(content, file.originalname, file.mimetype)) {
        await Promise.all(files.map(item => fs.rm(item.path, { force: true })));
        return res.status(400).json({ error: 'Le contenu du fichier ne correspond pas à son type déclaré.' });
      }
    }
    next();
  } catch (error) {
    await Promise.all(files.map(item => fs.rm(item.path, { force: true }).catch(() => undefined)));
    next(error);
  }
};

router.use(authMiddleware, adminOnly);

// Upload simple
router.post('/upload', uploadLimit, uploadConcurrency, upload.single('file'), validateUploadedContent, uploadFile);

// Upload multiple fichiers (max 10 fichiers, clé 'files')
router.post('/upload-multiple', uploadLimit, uploadConcurrency, upload.array('files', 10), validateUploadedContent, uploadFiles);

// Lister les fichiers
router.get('/list', listFiles);

router.use((error: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (error instanceof multer.MulterError || error?.message === 'Type de fichier non autorisé.') {
    return res.status(400).json({ error: error.message || 'Fichier invalide.' });
  }
  next(error);
});

export default router;
