// src/services/metier/authService.ts
import bcrypt from "bcrypt";
import mongoose from "mongoose";
import { referralService } from "./referralService";
import { Affiliate } from "../../models/Affiliate";
import { phone } from "../../utils/phone";
import { codeGenerator } from "../../utils/codeGenerator";
import User, { IUser } from "../../models/User";
import { Vendeur } from "../../models/Vendeur";
import { Client } from "../../models/Client";
import { emailService } from "../utilitaires/emailService";
import { validators } from "../../utils/validators";
import { otp as otpUtil } from "../../utils/otp";
import {
  AuthError,
  NotFoundError,
  ValidationError,
  ConflictError,
} from "../../utils/errors";

// ============================================================
// Types
// ============================================================
export interface RegisterPayload {
  becomeAffiliate?: boolean;
  referralCode?: string;
  telephone?: string;
  email: string;
  password: string;
  role: "client" | "vendeur" | "admin";
  username?: string;
  avatar?: string;
  profileData?: Record<string, any>;
}

export interface UpdateUserPayload {
  username?: string;
  avatar?: string;
  profileData?: Record<string, any>;
}

// ============================================================
// Constantes
// ============================================================
const OTP_TTL_MINUTES = 30;
const PASSWORD_RESET_TTL_MINUTES = 10;

// ============================================================
// Service
// ============================================================
export const authService = {
  // ---------- LOGIN ----------
  async login(email: string, password: string) {
    if (typeof email !== "string" || typeof password !== "string" || email.length > 254 || password.length > 1024) {
      throw new AuthError("Email ou mot de passe incorrect.");
    }
    const user = await User.findOne({ email: email.trim().toLowerCase() }).select("+password");
    if (!user || !user.isActive) {
      throw new AuthError("Email ou mot de passe incorrect.");
    }
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      throw new AuthError("Email ou mot de passe incorrect.");
    }

    user.lastLoginAt = new Date();
    user.loginCount = (user.loginCount ?? 0) + 1;
    await user.save();

    return {
      id: user._id.toString(),
      email: user.email,
      role: user.role,
    };
  },

  // ---------- REGISTER ----------
  async register(payload: RegisterPayload) {
    const { email, password, role, username, avatar, profileData: incomingProfile } = payload;
    const allowed = role === "vendeur" ? ["whatsappNumber", "advantage", "availability", "paymentAmount", "photoUrls", "networks", "openingTime", "closingTime"] : ["whatsappNumber", "rechargePhone", "address"];
    const profileData = Object.fromEntries(allowed.filter(key => incomingProfile?.[key] !== undefined).map(key => [key, incomingProfile![key]]));
    if (role !== "client" && role !== "vendeur") {
      throw new ValidationError("Ce rôle n'est pas autorisé à l'inscription publique.");
    }

    // Validation
    if (!email || !password || !role) {
      throw new ValidationError("Tous les champs requis");
    }
    if (!validators.isEmail(email)) {
      throw new ValidationError("Email invalide");
    }
    if (!validators.isStrongPassword(password)) {
      throw new ValidationError("Mot de passe trop court (min. 6 caractères)");
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      throw new ConflictError("Email déjà utilisé");
    }

    const affiliatePhone = payload.becomeAffiliate ? phone.normalize(payload.telephone ?? "") : null;
    if (payload.becomeAffiliate && !affiliatePhone) throw new ValidationError("Téléphone valide requis.");
    // Création du user
    const user = new User({
      email,
      password,
      role,
      username,
      avatar,
      isVerified: false,
    });

    // OTP de confirmation
    const code = otpUtil.generate();
    user.emailConfirmationOtp = otpUtil.hash(code);
    user.emailConfirmationExpires = otpUtil.expiryFromNow(OTP_TTL_MINUTES);

    let profile: any = null;
    await mongoose.connection.transaction(async session => {
        // Reset the raw password if MongoDB retries this transaction.
        user.password = password;
        if (payload.becomeAffiliate) {
          user.isAffiliate = true;
          user.codeParrainage = await codeGenerator.generateUnique(async code =>
            !!(await User.exists({ codeParrainage: code }).session(session)));
        }
        await user.save({ session });
        if (role === "vendeur") {
          const sellerProfile = { ...(profileData ?? {}), _id: user._id, email };
          [profile] = await Vendeur.create([sellerProfile], { session });
        } else {
          const clientProfile = { ...(profileData ?? {}), _id: user._id,
            whatsappNumber: profileData?.whatsappNumber ?? affiliatePhone ?? payload.telephone };
          [profile] = await Client.create([clientProfile], { session });
        }
        if (payload.becomeAffiliate && affiliatePhone) await Affiliate.create([{
          _id: user._id, telephone: affiliatePhone, telephoneVerifie: false, statut: "en_attente"
        }], { session });
        await referralService.attribuerParrain(String(user._id), payload.referralCode, "lien", session);
    });

    // Envoi de l'email (on ne bloque pas si échec)
    try {
      await emailService.sendConfirmationOtp(email, code);
    } catch {
      console.error("Envoi de confirmation indisponible.");
    }

    return {
      user: {
        id: user._id.toString(),
        email: user.email,
        role: user.role,
      },
      profile,
    };
  },

  // ---------- CONFIRM USER ----------
  async confirmUser(email: string, code: string) {
    if (!email || !code) {
      throw new ValidationError("Email et code requis");
    }
    if (!validators.isOtp(code)) {
      throw new ValidationError("Code OTP invalide");
    }

    const otpHash = otpUtil.hash(code);

    const user = await User.findOne({
      email,
      emailConfirmationOtp: otpHash,
      emailConfirmationExpires: { $gt: new Date() },
    });

    if (!user) {
      throw new AuthError("OTP invalide ou expiré");
    }

    if (user.isVerified) {
      return {
        alreadyVerified: true,
        user: {
          id: user._id.toString(),
          email: user.email,
          role: user.role,
        },
      };
    }

    user.isVerified = true;
    user.emailConfirmationOtp = undefined;
    user.emailConfirmationExpires = undefined;
    user.lastLoginAt = new Date();
    user.loginCount = (user.loginCount ?? 0) + 1;

    await user.save();

    return {
      alreadyVerified: false,
      user: {
        id: user._id.toString(),
        email: user.email,
        role: user.role,
      },
    };
  },

  // ---------- PASSWORD RESET ----------
  async requestPasswordReset(email: string) {
    if (typeof email !== "string" || !validators.isEmail(email.trim())) {
      throw new ValidationError("Adresse email invalide.");
    }

    const code = otpUtil.generate();
    const passwordResetOtp = otpUtil.hash(code);
    const passwordResetExpires = otpUtil.expiryFromNow(PASSWORD_RESET_TTL_MINUTES);
    const user = await User.findOneAndUpdate({
      email: email.trim().toLowerCase(),
      $or: [
        { passwordResetExpires: { $exists: false } },
        { passwordResetExpires: { $lte: new Date(passwordResetExpires.getTime() - 60_000) } },
      ],
    }, {
      $set: { passwordResetOtp, passwordResetExpires, passwordResetAttempts: 0 },
    });
    if (!user) return { sent: true };

    try {
      await emailService.sendPasswordResetOtp(user.email, code);
    } catch {
      await User.updateOne({ _id: user._id, passwordResetOtp }, {
        $unset: { passwordResetOtp: 1, passwordResetExpires: 1, passwordResetAttempts: 1 },
      });
      console.error("[Password reset] SMTP delivery failed");
      // The public response remains identical for existing and unknown accounts.
    }

    return { sent: true };
  },

  async resetPasswordWithOtp(email: string, code: string, newPassword: string) {
    if (typeof email !== "string" || !validators.isEmail(email.trim()) ||
        typeof code !== "string" || !validators.isOtp(code)) {
      throw new ValidationError("Saisissez une adresse email et un code à 6 chiffres valides.");
    }
    if (!validators.isStrongPassword(newPassword) || Buffer.byteLength(newPassword, "utf8") > 72) {
      throw new ValidationError("Le mot de passe doit contenir au moins 6 caractères et au plus 72 octets.");
    }

    const user = await User.findOneAndUpdate({
      email: email.trim().toLowerCase(),
      passwordResetExpires: { $gt: new Date() },
      $or: [
        { passwordResetAttempts: { $exists: false } },
        { passwordResetAttempts: { $lt: 5 } },
      ],
    }, { $inc: { passwordResetAttempts: 1 } }).select("+passwordResetOtp");
    const passwordResetOtp = otpUtil.hash(code);
    if (!user || user.passwordResetOtp !== passwordResetOtp) {
      throw new AuthError("Code invalide, expiré ou nombre d’essais atteint. Demandez un nouveau code si nécessaire.");
    }

    const result = await User.updateOne({
      _id: user._id, passwordResetOtp, passwordResetExpires: { $gt: new Date() },
    }, {
      $set: { password: await bcrypt.hash(newPassword, 10) },
      $unset: { passwordResetOtp: 1, passwordResetExpires: 1, passwordResetAttempts: 1 },
    });
    if (!result.modifiedCount) throw new AuthError("Ce code n’est plus valide.");
    return { success: true };
  },

  // ---------- GET PROFILE ----------
  async getUserProfile(userId: string) {
    const user = await User.findById(userId);
    if (!user) {
      throw new NotFoundError("Utilisateur introuvable");
    }

    let roleInfo: any = null;
    switch (user.role) {
      case "vendeur":
        roleInfo = await Vendeur.findOne({ _id: user._id });
        break;
      case "client":
        roleInfo = await Client.findOne({ _id: user._id });
        break;
      default:
        roleInfo = null;
    }

    return {
      id: user._id.toString(),
      email: user.email,
      role: user.role,
      username: user.username,
      avatar: user.avatar,
      isPremium: user.isPremium,
      isAffiliate: user.isAffiliate,
      codeParrainage: user.codeParrainage,
      isVerified: user.isVerified,
      profile: roleInfo,
      lastLoginAt: user.lastLoginAt ?? null,
      loginCount: user.loginCount ?? 0,
      actionsCount: user.actionsCount ?? 0,
      createdAt: user.createdAt,
    };
  },

  // ---------- UPDATE USER ----------
  async updateUser(userId: string, payload: UpdateUserPayload) {
    const { username, avatar, profileData } = payload;

    const user = await User.findById(userId);
    if (!user) {
      throw new NotFoundError("Utilisateur introuvable");
    }

    if (username !== undefined) user.username = username;
    if (avatar !== undefined) user.avatar = avatar;
    await user.save();

    let vendeurProfile = null;
    let clientProfile = null;

    if (user.role === "vendeur" && profileData) {
      const allowedProfileData = Object.fromEntries(
        ["whatsappNumber", "advantage", "availability", "paymentAmount", "photoUrls", "networks", "openingTime", "closingTime"]
          .filter(key => profileData[key] !== undefined).map(key => [key, profileData[key]])
      );

      vendeurProfile = await Vendeur.findByIdAndUpdate(
        user._id,
        { $set: allowedProfileData },
        { returnDocument: "after" }
      );
    }

    if (user.role === "client" && profileData) {
      const allowedProfileData = Object.fromEntries(
        ["whatsappNumber", "rechargePhone", "address"]
          .filter(key => profileData[key] !== undefined).map(key => [key, profileData[key]])
      );

      clientProfile = await Client.findByIdAndUpdate(
        user._id,
        { $set: allowedProfileData },
        { returnDocument: "after" }
      );
    }

    return {
      _id: user._id.toString(),
      email: user.email,
      username: user.username,
      avatar: user.avatar,
      role: user.role,
      isVerified: user.isVerified,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      profile: user.role === "vendeur" ? vendeurProfile : clientProfile,
    };
  },
};

export type AuthService = typeof authService;
