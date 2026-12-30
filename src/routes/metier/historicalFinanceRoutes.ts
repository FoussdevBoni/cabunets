import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { createHash } from "crypto";
import { authMiddleware } from "../../middlewares/authMiddleware";
import { boundedUploadStorage, uploadBodyDeadline } from "../../middlewares/boundedUploadStorage";
import { uploadConcurrency, uploadLimit, uploadWork, privateReadLimit, initiationLimit } from "../../middlewares/operationRateLimit";
import { HistoricalEvidence } from "../../models/HistoricalDecision";
import User from "../../models/User";
import { privateAttachmentService } from "../../services/utilitaires/privateAttachmentService";
import { privateUploadTarget } from "../../services/utilitaires/uploadTargets";
import { trackedUpload } from "../../services/utilitaires/uploadBudget";
import { parsePrivateAttachment } from "../../utils/privateAttachment";
import { approveHistorical, diagnoseHistorical, previewHistorical } from "../../services/metier/historicalDecisionService";
import { historicalDiagnostic, readHistoricalSnapshot } from "../../services/metier/historicalSnapshot";
import { historicalOwnerDirectory } from "../../services/metier/historicalOwnerDirectory";
import { AppError, ValidationError } from "../../utils/errors";

const router = Router();
router.use(authMiddleware, (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.user?.role !== "admin" || req.user.impersonatedBy) return res.sendStatus(403);
  next();
});
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    try { const result = await fn(req, res); if (!res.headersSent) return res.json(result); }
    catch (e) {
      if (e instanceof AppError) return res.status(e.statusCode).json({ message: e.message });
      if ((e as any)?.code === 11000) return res.status(409).json({ message: "Référence déjà enregistrée." });
      return res.status(503).json({ message: "Gestion historique temporairement indisponible." });
    }
  };
router.get("/owners-page", handle(req => historicalOwnerDirectory(
  typeof req.query.q === "string" ? req.query.q : "",
  typeof req.query.cursor === "string" ? req.query.cursor : "")));
router.get("/owners", handle(async req => {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 60) : "";
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sellers = await User.find({ role: "vendeur", ...(q ? { username: { $regex: escaped, $options: "i" } } : {}) })
    .select("_id username").sort({ _id: -1 }).limit(30).maxTimeMS(3000).lean();
  return [{ owner: "cabunet", label: "Cabunets" }, ...sellers.map(s => ({ owner: "vendeur:" + s._id, label: s.username || String(s._id) }))];
}));
// La liste des comptes reste consultable par les administrateurs même lorsque
// les opérations de gestion financière historique sont désactivées.
router.use((_req, res, next) => {
  if (process.env.HISTORICAL_FINANCE_ENABLED !== "true")
    return res.status(503).json({ message: "La vérification financière des anciens soldes est actuellement suspendue. Aucun solde n’a été modifié." });
  next();
});
router.get("/diagnostic", handle(req => diagnoseHistorical(String(req.query.owner || ""), req.query)));
router.get("/export", handle(async (req, res) => {
  const owner = String(req.query.owner || "");
  const report = historicalDiagnostic(await readHistoricalSnapshot(owner), owner);
  if (Buffer.byteLength(JSON.stringify(report)) > 6000000) throw new ValidationError("Rapport trop volumineux.");
  res.setHeader("Content-Disposition", 'attachment; filename="rapprochement-historique.json"');
  return report;
}));
router.post("/simulate", initiationLimit, handle(req => previewHistorical(req.body)));
router.post("/approve", initiationLimit, handle(req => approveHistorical(req.body?.proposal, req.body?.hash,
  req.body?.confirmation, String(req.user?.userId || ""))));
const upload = multer({ storage: boundedUploadStorage(10 * 1024 * 1024),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 2, parts: 3, fieldSize: 500 } });
router.post("/evidence", uploadLimit, uploadBodyDeadline, uploadConcurrency, upload.single("file"), uploadWork(handle(async req => {
  const file = req.file, owner = String(req.user?.userId || ""), reference = req.body?.reference, nature = req.body?.nature;
  if (!file || typeof reference !== "string" || !reference.trim() || reference.length > 200 ||
      typeof nature !== "string" || !nature.trim() || nature.length > 100)
    throw new ValidationError("Document, nature et référence requis.");
  const sha256 = createHash("sha256").update(file.buffer).digest("hex");
  const prior = await HistoricalEvidence.findOne({ owner, sha256 }).lean();
  if (prior) return { id: prior._id, sha256, reference: prior.reference };
  const attachment = await trackedUpload(owner, file.buffer.length,
    id => privateAttachmentService.upload(owner, file, "financial-evidence", id),
    id => privateUploadTarget(owner, "financial-evidence", file.originalname, id));
  const evidence = await HistoricalEvidence.create({ owner, sha256, attachment, reference: reference.trim(), nature: nature.trim() });
  return { id: evidence._id, sha256, reference: evidence.reference };
})));
router.get("/evidence", privateReadLimit, handle(async req => {
  const offset = Number(req.query.offset || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw new ValidationError("Pagination invalide.");
  const rows = await HistoricalEvidence.find().select("_id sha256 reference nature createdAt")
    .sort({ _id: -1 }).skip(offset).limit(51).maxTimeMS(3000).lean();
  return { rows: rows.slice(0, 50).map(e => ({ id: String(e._id), sha256: e.sha256, reference: e.reference,
    nature: e.nature, createdAt: e.createdAt })), hasMore: rows.length > 50 };
}));
router.get("/evidence/:id", privateReadLimit, handle(async req => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) throw new ValidationError("Référence invalide.");
  const e = await HistoricalEvidence.findById(req.params.id).lean();
  const path = parsePrivateAttachment(e?.attachment);
  if (!e || path?.kind !== "financial-evidence") throw new ValidationError("Justificatif introuvable.");
  return { url: await privateAttachmentService.signedUrl(path.path), sha256: e.sha256, reference: e.reference, nature: e.nature };
}));
router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof multer.MulterError) return res.status(400).json({ message: "Fichier invalide." });
  next(error);
});
export default router;
