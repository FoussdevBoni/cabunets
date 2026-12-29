import { Request, Response } from "express";
import { TransactionFeeRevision, FeeDraft } from "../../models/TransactionFeeRevision";
import { FeeKind, PaymentShares, WithdrawalShares, validateShares } from "../../services/metier/transactionFees";

export async function getFeeDrafts(req: Request, res: Response) {
  try {
    const before = req.query.before === undefined ? undefined : Number(req.query.before);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
      return res.status(400).json({ message: "Curseur invalide." });
    const latest = await TransactionFeeRevision.findOne().sort({ _id: -1 }).lean();
    const history = await TransactionFeeRevision.find(before ? { _id: { $lt: before } } : {})
      .sort({ _id: -1 }).limit(50).lean();
    return res.json({ latest: latest || null, history, state: "draft" });
  } catch {
    return res.status(500).json({ message: "Impossible de charger les répartitions." });
  }
}

export async function saveFeeDraft(req: Request, res: Response) {
  const { kind, shares, expectedVersion } = req.body || {};
  if (!["payment", "withdrawal"].includes(kind) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
    return res.status(400).json({ message: "Demande invalide." });
  let valid: PaymentShares | WithdrawalShares;
  try { valid = validateShares(kind as FeeKind, shares); }
  catch (error) { return res.status(400).json({ message: (error as Error).message }); }
  const actor = req.user?.impersonatedBy?.adminId || req.user?.userId;
  if (!actor) return res.status(403).json({ message: "Administrateur requis." });
  try {
    const latest = await TransactionFeeRevision.findOne().sort({ _id: -1 }).lean();
    const version = latest?._id || 0;
    if (version !== expectedVersion) return res.status(409).json({ message: "La configuration a changé. Actualisez avant de sauvegarder." });
    const previous: FeeDraft = latest?.values || {};
    const values: FeeDraft = { ...previous, [kind]: valid };
    const revision = await TransactionFeeRevision.create({ _id: version + 1, values, previous,
      changedBy: String(actor), changedAt: new Date(), state: "draft" });
    return res.status(201).json({ latest: revision, state: "draft" });
  } catch (error: any) {
    if (error?.code === 11000) return res.status(409).json({ message: "La configuration a changé. Actualisez avant de sauvegarder." });
    return res.status(500).json({ message: "Impossible de sauvegarder la répartition." });
  }
}
