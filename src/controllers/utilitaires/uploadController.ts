// controllers/uploadController.ts
import { Request, Response } from 'express';
import { uploadService } from '../../services/utilitaires/uploadService';
import { isSafeUploadPath, validateFileContent } from '../../utils/uploadValidation';
import { parsePrivateAttachment } from "../../utils/privateAttachment";
import { privateAttachmentService } from "../../services/utilitaires/privateAttachmentService";
import { trackedUpload, UploadBudgetExceeded } from "../../services/utilitaires/uploadBudget";
import { privateUploadTarget, publicUploadTarget } from "../../services/utilitaires/uploadTargets";
import Notification from "../../models/Notification";

function resolveUploadScope(req: Request, res: Response): { bucket: string; path: string } | null {
  const user = req.user;
  if (!user) {
    res.status(401).json({ message: "Non authentifié" });
    return null;
  }

  const bucket = req.body.bucket || "uploads";
  const filePath = req.body.path || `users/${user.userId}`;
  if (bucket !== "uploads" || !isSafeUploadPath(filePath)) {
    res.status(400).json({ message: "Bucket ou chemin de fichier invalide." });
    return null;
  }

  const isAdmin = user.role === "admin" || !!user.impersonatedBy;
  if (!isAdmin && filePath !== `users/${user.userId}` && !filePath.startsWith(`users/${user.userId}/`)) {
    res.status(403).json({ message: "Accès refusé à cet espace de fichiers." });
    return null;
  }

  return { bucket, path: filePath };
}

function hasValidFileContent(file: Express.Multer.File): boolean {
  return !!validateFileContent(file.buffer, file.originalname, file.mimetype);
}

export const uploadFile = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ message: "Non authentifié" });

    const file = req.file;

    if (!file) {
      return res.status(400).json({ message: "Aucun fichier fourni" });
    }

    if (req.body.purpose !== undefined && !["reclamation", "notification"].includes(req.body.purpose)) {
      return res.status(400).json({ message: "Usage du fichier invalide." });
    }
    if (req.body.purpose === "notification" && user.role !== "admin" && !user.impersonatedBy) {
      return res.status(403).json({ message: "Accès refusé." });
    }
    if (req.body.purpose === "reclamation" || req.body.purpose === "notification") {
      if (!hasValidFileContent(file)) return res.status(400).json({ message: "Type ou contenu de fichier invalide." });
      try {
        const notification = req.body.purpose === "notification";
        const owner = notification ? user.impersonatedBy?.adminId ?? user.userId : user.userId;
        const kind = notification ? "notifications" : "reclamations";
        const url = await trackedUpload(owner, file.buffer.length,
          id => privateAttachmentService.upload(owner, file, kind, id),
          id => privateUploadTarget(owner, kind, file.originalname, id));
        return res.status(200).json({ url, message: "Fichier uploadé avec succès" });
      } catch (error) {
        if (error instanceof UploadBudgetExceeded) return res.status(409).json({ message: "Limite technique de stockage atteinte." });
        return res.status(503).json({ message: "Le stockage privé est temporairement indisponible." });
      }
    }

    const scope = resolveUploadScope(req, res);
    if (!scope) return res;
    if (!hasValidFileContent(file)) return res.status(400).json({ message: "Type ou contenu de fichier invalide." });

    const url = await trackedUpload(user.userId, file.buffer.length, uploadId => uploadService.upload({
      bucket: scope.bucket,
      path: scope.path,
      file, uploadId
    }), id => publicUploadTarget(scope.bucket, scope.path, file.originalname, id));

    res.status(200).json({ url, message: "Fichier uploadé avec succès" });
  } catch (error: any) {
    if (error instanceof UploadBudgetExceeded) return res.status(409).json({ message: "Limite technique de stockage atteinte." });
    console.error("Erreur upload:", error?.name || "Error");
    res.status(500).json({ message: "Erreur lors de l'upload" });
  }
};

export const getPrivateAttachmentUrl = async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const reference = req.query.reference;
  if (typeof reference !== "string") return res.status(400).json({ message: "Référence invalide." });
  const attachment = parsePrivateAttachment(reference);
  if (!attachment) return res.status(400).json({ message: "Référence invalide." });
  if (!req.user) return res.status(401).json({ message: "Veuillez vous connecter." });
  try {
    const admin = req.user.role === "admin";
    if (attachment.kind === "financial-evidence" && (!admin || req.user.impersonatedBy))
      return res.status(403).json({ message: "Accès refusé." });
    const allowed = admin || (attachment.kind === "reclamations"
      ? req.user.userId === attachment.ownerId
      : !!(await Notification.exists({ attachments: reference, type: { $in: ["private", "whatsapp"] }, receivers: req.user.userId })));
    if (!allowed) return res.status(403).json({ message: "Accès refusé." });
    return res.json({ url: await privateAttachmentService.signedUrl(attachment.path) });
  } catch {
    return res.status(503).json({ message: "Le stockage privé est temporairement indisponible." });
  }
};

// Nouvelle fonction pour upload multiple avec progression
export const uploadMultipleFiles = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ message: "Non authentifié" });

    const files = req.files as Express.Multer.File[];

    if (!files || files.length === 0) {
      return res.status(400).json({ message: "Aucun fichier fourni" });
    }

    const scope = resolveUploadScope(req, res);
    if (!scope) return res;
    if (files.some(file => !hasValidFileContent(file))) return res.status(400).json({ message: "Type ou contenu de fichier invalide." });

    // Utiliser Server-Sent Events (SSE) pour la progression
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const urls: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      
      try {
        const url = await trackedUpload(user.userId, file.buffer.length, uploadId => uploadService.upload({
          bucket: scope.bucket,
          path: scope.path,
          file, uploadId
        }), id => publicUploadTarget(scope.bucket, scope.path, file.originalname, id));
        
        urls.push(url);
        
        // Envoyer la progression
        res.write(`data: ${JSON.stringify({
          type: 'progress',
          current: i + 1,
          total: files.length,
          file: file.originalname,
          status: 'success',
          url
        })}\n\n`);
        
      } catch (error: any) {
        // Envoyer l'erreur
        res.write(`data: ${JSON.stringify({
          type: 'error',
          current: i + 1,
          total: files.length,
          file: file.originalname,
          error: "Erreur lors de l'upload de ce fichier."
        })}\n\n`);
      }
    }

    // Envoyer la réponse finale
    res.write(`data: ${JSON.stringify({
      type: 'complete',
      urls,
      total: files.length,
      success: urls.length
    })}\n\n`);
    
    res.end();

  } catch (error: any) {
    console.error("Erreur upload multiple:", error?.name || "Error");
    res.status(500).json({ message: "Erreur lors de l'upload" });
  }
};

// Version simplifiée sans SSE (retourne juste les URLs)
export const uploadMultipleFilesSimple = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ message: "Non authentifié" });

    const files = req.files as Express.Multer.File[];

    if (!files || files.length === 0) {
      return res.status(400).json({ message: "Aucun fichier fourni" });
    }

    const scope = resolveUploadScope(req, res);
    if (!scope) return res;
    if (files.some(file => !hasValidFileContent(file))) return res.status(400).json({ message: "Type ou contenu de fichier invalide." });

    const urls: string[] = [];

    for (const file of files) {
      const url = await trackedUpload(user.userId, file.buffer.length, uploadId => uploadService.upload({
        bucket: scope.bucket,
        path: scope.path,
        file, uploadId
      }), id => publicUploadTarget(scope.bucket, scope.path, file.originalname, id));
      urls.push(url);
    }

    res.status(200).json({ 
      urls, 
      message: `${urls.length} fichier(s) uploadé(s) avec succès` 
    });
  } catch (error: any) {
    console.error("Erreur upload multiple:", error?.name || "Error");
    res.status(500).json({ message: "Erreur lors de l'upload" });
  }
};

export const deleteFile = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ message: "Non authentifié" });

    const scope = resolveUploadScope(req, res);
    if (!scope) return res;
    if (!req.body.bucket || !req.body.path) {
      return res.status(400).json({ message: "Bucket et path requis" });
    }

    await uploadService.delete(scope.bucket, scope.path);
    res.status(200).json({ message: "Fichier supprimé avec succès" });
  } catch (error: any) {
    console.error("Erreur suppression:", error?.name || "Error");
    res.status(500).json({ message: "Erreur lors de la suppression" });
  }
};
