import { Request, Response } from "express";
import validator from "validator";
import User from "../../models/User";
import { emailService } from "../../services/utilitaires/emailService";

export const sendEmail = async (req: Request, res: Response) => {
  const { subject, text, html, to } = req.body;

  if (typeof to !== "string" || !validator.isEmail(to) || typeof subject !== "string" || !subject.trim() || /[\r\n]/.test(subject + to) || subject.length > 200 || typeof text !== "string" || !text.trim() || text.length > 20000 || (html !== undefined && (typeof html !== "string" || html.length > 50000))) {
    return res.status(400).json({ error: "Destinataire, sujet ou contenu invalide." });
  }

  try {
    if (!(await User.exists({ email: to.trim().toLowerCase(), isActive: { $ne: false } }))) {
      return res.status(404).json({ error: "Destinataire introuvable." });
    }
    await emailService.sendAdminMessage({ to, subject, text, html });

    return res.status(200).json({
      message: "Email envoyé.",
    });

  } catch (error: any) {
    console.error("Envoi email administrateur indisponible", error instanceof Error ? error.name : "Error");

    return res.status(502).json({
      error: "Service mail indisponible",
    });
  }
};
