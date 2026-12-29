import { emailService } from "../services/utilitaires/emailService";

export const sendOtpEmail = async (to: string, otp: string, subject?: string) => {
  if (!/^\d{6}$/.test(otp)) throw new Error("Code invalide.");
  await emailService.sendAdminMessage({
    to, subject: subject || "Vérification par code OTP",
    text: `Votre code OTP est : ${otp}`,
    html: `<p>Votre code OTP est : <strong>${otp}</strong></p>`,
  });
};
