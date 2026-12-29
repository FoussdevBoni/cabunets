import { emailService } from "../services/utilitaires/emailService";

export const sendEmail = async (subject: string, text: string, html: string, to: string) => {
  await emailService.sendAdminMessage({ subject, text, html, to });
};
