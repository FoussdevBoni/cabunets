// controllers/reclamationController.ts
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { reclamationService } from '../../services/metier/reclamationService';
import { validateLinkedEntities, validateReclamationAttachments } from '../../services/metier/reclamationSecurity';

export const createReclamation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const userId = req.user?.userId;
    const { objet, description, attachements, linkedEntities } = req.body;

    if (!userId) {
      return res.status(400).json({ error: 'Le userId est obligatoire' });
    }

    if (!objet) {
      return res.status(400).json({ error: 'L\'objet est obligatoire' });
    }

    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    const linked = await validateLinkedEntities(linkedEntities, userId, isAdmin);
    if ("error" in linked) return res.status(linked.status).json({ error: linked.error });
    const attachments = validateReclamationAttachments(attachements, userId);
    if ("error" in attachments) return res.status(attachments.status).json({ error: attachments.error });

    const reclamation = await reclamationService.createReclamation({
      userId,
      user: new Types.ObjectId(userId),
      objet,
      description,
      statut: 'soumise',
      attachements: attachments.value,
      linkedEntities: linked.value,
    });

    return res.status(201).json({
      success: true,
      message: 'Réclamation créée avec succès',
      reclamation,
    });

  } catch (err: any) {
    console.error('Erreur createReclamation:', err?.name || "Error");
    return res.status(500).json({
      error: 'Erreur lors de la création de la réclamation',
    });
  }
};

export const getReclamations = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { day, week, month, year, statut, clientId, ...filters } = req.query;
    let query: any = { ...filters };

    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin) query.userId = req.user!.userId;

    if (clientId && isAdmin) {
      query.clientId = clientId;
    }

    if (statut) {
      query.statut = statut;
    }

    if (day || week || month || year) {
      const now = new Date();
      let start: Date | null = null;
      let end: Date | null = null;

      if (day) {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      } else if (week) {
        const dayOfWeek = now.getDay();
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

    const reclamations = await reclamationService.getReclamations(query);
    return res.json(reclamations);
  } catch (err: any) {
    console.error('❌ Erreur getReclamations:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération des réclamations' });
  }
};

export const getReclamationById = async (req: Request, res: Response): Promise<Response> => {
  try {
    const reclamation = await reclamationService.getReclamationById(req.params.id);
    if (!reclamation) {
      return res.status(404).json({ error: 'Réclamation non trouvée' });
    }
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin && reclamation.userId !== req.user?.userId) return res.status(403).json({ error: 'Accès refusé.' });
    return res.json(reclamation);
  } catch (err: any) {
    console.error('❌ Erreur getReclamationById:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération de la réclamation' });
  }
};

export const updateReclamation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const existing = await reclamationService.getReclamationById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Réclamation non trouvée' });
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin && (existing.userId !== req.user?.userId || existing.statut !== "soumise")) return res.status(403).json({ error: 'Accès refusé.' });
    let changes: Record<string, unknown>;
    {
      const userId = isAdmin ? existing.userId : req.user!.userId;
      const linked = await validateLinkedEntities(req.body.linkedEntities ?? existing.linkedEntities, userId, isAdmin);
      if ("error" in linked) return res.status(linked.status).json({ error: linked.error });
      const attachments = validateReclamationAttachments(
        req.body.attachements ?? existing.attachements,
        userId,
        existing.attachements ?? [],
      );
      if ("error" in attachments) return res.status(attachments.status).json({ error: attachments.error });
      changes = {
        objet: req.body.objet,
        description: req.body.description,
        attachements: attachments.value,
        linkedEntities: linked.value,
        ...(isAdmin && ["soumise", "en_cours", "resolue", "rejetee"].includes(req.body.statut) ? { statut: req.body.statut } : {}),
      };
    }
    const reclamation = await reclamationService.updateReclamation(req.params.id, changes, isAdmin ? undefined : req.user!.userId);
    if (!reclamation) {
      return res.status(409).json({ error: 'La réclamation a changé. Actualisez-la avant de continuer.' });
    }
    return res.json(reclamation);
  } catch (err: any) {
    console.error('❌ Erreur updateReclamation:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la mise à jour de la réclamation' });
  }
};

export const deleteReclamation = async (req: Request, res: Response): Promise<Response> => {
  try {
    const existing = await reclamationService.getReclamationById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Réclamation non trouvée' });
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin && (existing.userId !== req.user?.userId || existing.statut !== "soumise")) return res.status(403).json({ error: 'Accès refusé.' });
    const reclamation = await reclamationService.deleteReclamation(req.params.id, isAdmin ? undefined : req.user!.userId);
    if (!reclamation) {
      return res.status(409).json({ error: 'La réclamation a changé. Actualisez-la avant de continuer.' });
    }
    return res.json({ message: 'Réclamation supprimée avec succès' });
  } catch (err: any) {
    console.error('❌ Erreur deleteReclamation:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la suppression de la réclamation' });
  }
};

export const deleteManyReclamations = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Liste d\'IDs invalide' });
    }
    const result = await reclamationService.deleteManyReclamations(ids);
    return res.status(200).json({
      message: `${result.deletedCount} réclamations supprimées`,
      deletedCount: result.deletedCount
    });
  } catch (err: any) {
    console.error('❌ Erreur deleteManyReclamations:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la suppression multiple' });
  }
};

export const updateReclamationStatut = async (req: Request, res: Response): Promise<Response> => {
  try {
    const { statut } = req.body;
    const validStatuts = ['soumise', 'en_cours', 'resolue', 'rejetee'];
    
    if (!statut || !validStatuts.includes(statut)) {
      return res.status(400).json({ 
        error: 'Statut invalide. Les statuts valides sont soumise, en_cours, resolue et rejetee.'
      });
    }

    const reclamation = await reclamationService.updateStatut(req.params.id, statut);
    if (!reclamation) {
      return res.status(404).json({ error: 'Réclamation non trouvée' });
    }
    return res.status(200).json({
      success: true,
      message: 'Statut mis à jour avec succès',
      reclamation
    });
  } catch (err: any) {
    console.error('❌ Erreur updateReclamationStatut:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la mise à jour du statut' });
  }
};

export const getTodayReclamations = async (req: Request, res: Response): Promise<Response> => {
  try {
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    const all = isAdmin ? await reclamationService.getTodayReclamations() : await reclamationService.getReclamations({ userId: req.user!.userId });
    const today = new Date();
    const reclamations = all.filter(item => {
      const date = new Date(item.createdAt);
      return date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
    });
    return res.json(reclamations);
  } catch (err: any) {
    console.error('❌ Erreur getTodayReclamations:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération des réclamations du jour' });
  }
};

export const getReclamationsStats = async (req: Request, res: Response): Promise<Response> => {
  try {
    const isAdmin = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdmin) {
      const reclamations = await reclamationService.getReclamations({ userId: req.user!.userId });
      const counts = reclamations.reduce((result: Record<string, number>, item) => {
        result[item.statut] = (result[item.statut] || 0) + 1;
        return result;
      }, {});
      const today = new Date();
      const todayCount = reclamations.filter(item => {
        const date = new Date(item.createdAt);
        return date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
      }).length;
      return res.json({ stats: Object.entries(counts).map(([_id, count]) => ({ _id, count })), todayCount });
    }
    const stats = await reclamationService.getStats();
    return res.json(stats);
  } catch (err: any) {
    console.error('❌ Erreur getReclamationsStats:', "Error");
    return res.status(500).json({ error: 'Erreur lors de la récupération des statistiques' });
  }
};
