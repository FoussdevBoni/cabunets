import { Request, Response } from 'express';
import { Offre } from '../../models/Offre';
import { Vendeur } from "../../models/Vendeur";

function offerScope(req: Request) {
  if (req.user?.role === "admin") return {};
  if (req.user?.role === "vendeur") return { vendeurId: req.user.userId };
  return null;
}

function offerFields(body: Record<string, unknown>) {
  return Object.fromEntries(["network", "priceFC", "priceUSD", "units"]
    .filter(key => body[key] !== undefined).map(key => [key, body[key]]));
}

function validOfferFields(body: Record<string, unknown>, creating: boolean) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const networks = ["Airtel", "Vodacom", "Africell", "Orange"];
  if ((creating || body.network !== undefined) && !networks.includes(String(body.network))) return false;
  for (const key of ["priceFC", "priceUSD", "units"]) {
    const value = body[key];
    if (!creating && value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 ||
        (key === "units" && !Number.isSafeInteger(value))) return false;
  }
  return true;
}

export const createOffre = async (req: Request, res: Response) => {
  try {
    const scope = offerScope(req);
    if (!scope || !req.user) return res.status(403).json({ error: "Accès refusé." });
    if (!validOfferFields(req.body, true)) return res.status(400).json({ error: "Réseau, prix ou unités invalides." });
    const vendeurId = req.user.role === "admin" ? req.body.vendeurId : req.user.userId;
    if (typeof vendeurId !== "string" || !/^[a-f\d]{24}$/i.test(vendeurId)) {
      return res.status(400).json({ error: "Vendeur invalide." });
    }
    if (!(await Vendeur.exists({ _id: vendeurId }))) return res.status(404).json({ error: "Vendeur introuvable." });
    const vendeurName = req.user.role === "admin" ? req.body.vendeurName : req.user.username;
    if (typeof vendeurName !== "string" || !vendeurName.trim()) {
      return res.status(400).json({ error: "Le nom du vendeur est requis pour publier une offre." });
    }
    const offre = await Offre.create({ ...offerFields(req.body), vendeurId, vendeurName });
    res.status(201).json({ offre });
  } catch (err) {
    res.status(500).json({ error: 'Erreur lors de la création du offre', details: 'Une erreur interne est survenue.' });
  }
};

export const getOffres = async (req: Request, res: Response) => {
  try {
    const { day, week, month, year } = req.query;
    const query: Record<string, unknown> = {};
    for (const key of ["vendeurId", "network"]) {
      if (typeof req.query[key] === "string") query[key] = req.query[key];
    }

    // Gestion du filtre temporel
    if (day || week || month || year) {
      const now = new Date();
      let start: Date | null = null;
      let end: Date | null = null;

      if (day) {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      } else if (week) {
        const dayOfWeek = now.getDay(); // 0 = dimanche
        start = new Date(now);
        start.setDate(now.getDate() - dayOfWeek);
        start.setHours(0, 0, 0, 0);

        end = new Date(start);
        end.setDate(start.getDate() + 7);
      } else if (month) {
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      } else if (year) {
        start = new Date(now.getFullYear(), 0, 1);
        end = new Date(now.getFullYear() + 1, 0, 1);
      }

      if (start && end) {
        query.createdAt = { $gte: start, $lt: end };
      }
    }

    const offres = await Offre.find(query);


    res.json(offres);
  } catch (err) {
    res.status(500).json({ error: "Erreur lors de la récupération des offres" });
  }
};

export const getOffreById = async (req: Request, res: Response) => {
  try {
    const offre = await Offre.findById(req.params.id);
    if (!offre) return res.status(404).json({ error: 'Offre non trouvé' });
    res.json(offre);
  } catch (err) {
    res.status(500).json({ error: 'Erreur lors de la récupération du offre' });
  }
};

export const updateOffre = async (req: Request, res: Response) => {
  try {
    const scope = offerScope(req);
    if (!scope) return res.status(403).json({ error: "Accès refusé." });
    if (!validOfferFields(req.body, false) || (req.body.expectedVersion !== undefined &&
        (!Number.isSafeInteger(req.body.expectedVersion) || req.body.expectedVersion < 0))) {
      return res.status(400).json({ error: "Réseau, prix, unités ou version invalides." });
    }
    const current = await Offre.findOne({ _id: req.params.id, ...scope }).select("__v").lean();
    if (!current) return res.status(404).json({ error: "Offre introuvable." });
    const version = current.__v ?? 0;
    if (req.body.expectedVersion !== undefined && req.body.expectedVersion !== version) {
      return res.status(409).json({ error: "Cette offre a changé. Rechargez-la avant de modifier." });
    }
    const offre = await Offre.findOneAndUpdate(
      { _id: req.params.id, ...scope, __v: current.__v === undefined ? { $exists: false } : version },
      { $set: offerFields(req.body), $inc: { __v: 1 } }, { returnDocument: "after", runValidators: true });
    if (!offre) return res.status(409).json({ error: "Cette offre a changé. Rechargez-la avant de modifier." });
    res.json(offre);
  } catch (err) {
    res.status(500).json({ error: 'Erreur lors de la mise à jour du offre' });
  }
};

export const deleteOffre = async (req: Request, res: Response) => {
  try {
    const scope = offerScope(req);
    if (!scope) return res.status(403).json({ error: "Accès refusé." });
    const offre = await Offre.findOneAndDelete({ _id: req.params.id, ...scope });
    if (!offre) return res.status(404).json({ error: 'Offre non trouvé' });
    res.json({ message: 'Offre supprimé avec succès' });
  } catch (err) {
    res.status(500).json({ error: 'Erreur lors de la suppression du offre' });
  }
};
