// services/retraitService.ts
import Retrait, { IRetrait } from "../../models/Retrait";
import { formatPhone } from "../../utils/formatPhone";
import { cabupayPayoutService } from "../providers/cabupayPayoutService";
import { ConflictError, NotFoundError, ValidationError } from "../../utils/errors";
import { WalletService } from "./walletService";
import { Setting } from "../../models/Setting";
import { withdrawalValues } from "./withdrawalAccounting";
import { withWithdrawalReservation } from "./withdrawalReservation";
import { createHash } from "crypto";
import { withdrawalFeeQuote } from "./financialFeeQuotes";
import { availableForReservation } from "./withdrawalAccounting";
import { activePolicy } from "./financialFeePolicies";
import { roundMoney } from "./orderFinancialValues";

const walletService = new WalletService();

function withdrawalCurrency(value?: string): "CDF" | "USD" {
  const currency = String(value || "CDF").toUpperCase();
  if (currency !== "CDF" && currency !== "USD") throw new ValidationError("Devise de retrait invalide.");
  return currency;
}

function positiveAmount(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) throw new ValidationError("Le montant doit être supérieur à 0.");
  return amount;
}

export const retraitService = {
  async getRetraits(query: any): Promise<IRetrait[]> {
    return await Retrait.find(query).populate('vendeur').sort({ createdAt: -1 });
  },

  async getAllRetraits(): Promise<IRetrait[]> {
    return await Retrait.find().populate('vendeur').sort({ createdAt: -1 });
  },

  async getRetraitById(id: string): Promise<IRetrait | null> {
    return await Retrait.findById(id).populate('vendeur');
  },

  async getByPayoutId(payoutId: string): Promise<IRetrait | null> {
    return await Retrait.findOne({ payoutId }).populate('vendeur');
  },

  /**
   * Crée une simple DEMANDE de retrait.
   * Aucun payout n'est initié ici : c'est l'admin qui déclenche via validateRetrait.
   */
  async createRetrait(data: Partial<IRetrait>, quoteId?: string, requestKey?: string, actorId?: string, feeQuoteId?: string): Promise<{
    success: boolean;
    data: { retrait: IRetrait };
  }> {
    if (!data.vendeurId) {
      throw new Error("L'identifiant du vendeur est requis");
    }

    const amount = positiveAmount(data.amount);
    const currency = withdrawalCurrency(data.currency);
    if (requestKey !== undefined && !/^[A-Za-z0-9_-]{16,100}$/.test(requestKey))
      throw new ValidationError("Référence de retrait invalide.");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const requestKeyHash = requestKey ? hash(requestKey) : undefined;
    const fingerprintFields = ["vendeur", String(data.vendeurId), amount, currency, data.methodPayment?.type,
      data.methodPayment?.number, data.methodPayment?.intitule, data.correspondent || ""];
    if (actorId) fingerprintFields.push(actorId);
    const requestFingerprint = requestKeyHash ? hash(JSON.stringify(fingerprintFields)) : undefined;
    const replay = async () => {
      const prior = await Retrait.findOne({ requestKeyHash }).select("+requestFingerprint");
      if (!prior) return null;
      if (prior.type !== "vendeur" || prior.requestFingerprint !== requestFingerprint)
        throw new ConflictError("Cette référence correspond à un autre retrait. Retrouvez la demande précédente.");
      return prior;
    };
    if (requestKeyHash) {
      await Retrait.init();
      const prior = await replay();
      if (prior) return { success: true, data: { retrait: prior } };
    }

    const walletInfo = await walletService.getWalletDisponible(data.vendeurId.toString());
    const setting = await Setting.getDefault();
    const feeQuote = (await withdrawalFeeQuote({ amount, currency, correspondent: data.correspondent, owner: "vendeur" })).quote;
    if ((feeQuote?.id || undefined) !== (feeQuoteId || undefined))
      throw new ConflictError("Les frais du retrait ont changé. Vérifiez les conditions avant de confirmer.");
    const transfer = Number(feeQuote?.transfer ?? amount);
    const debit = Number(feeQuote?.walletDebit ?? amount);
    const financialSnapshot = { ...withdrawalValues(setting, debit, currency, quoteId), amount: transfer };
    const financialFeeSnapshot = feeQuote ? { ...feeQuote, platformFeeBase:
      roundMoney(setting.convertToBase(Number(feeQuote.parts.platform), currency)) } : undefined;
    const amountInBase = financialSnapshot.baseAmount;
    if (walletInfo.totalInBase.wallet < amountInBase) throw new ValidationError("Solde insuffisant pour ce retrait.");
    const availableInCurrency = setting.convertFromBase(walletInfo.totalInBase.wallet, currency);
    const soldeWalletApresPrevu = availableInCurrency - debit;

    const retrait = new Retrait({
      ...data, financialSnapshot, financialFeeSnapshot, requestKeyHash, requestFingerprint,
      amount: transfer,
      currency,
      soldeWalletAuMomentDemande: availableInCurrency,
      soldeWalletApresPrevu: soldeWalletApresPrevu, 
      status: "PENDING", // en attente de validation admin
    });
    try { await retrait.save(); }
    catch (error) {
      if (requestKeyHash && typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
        const prior = await replay();
        if (prior) return { success: true, data: { retrait: prior } };
      }
      throw error;
    }

    return {
      success: true,
      data: { retrait },
    };
  },

  async refreshRetrait(): Promise<any> {
    return
  },

  /**
   * Validation admin : déclenche RÉELLEMENT le payout PawaPay.
   * Reprend la logique qui était dans validateRetraitByAdmin.
   */
  async validateRetrait(id: string): Promise<{
    success: boolean;
    data: {
      retrait: IRetrait;
      status: string;
      pawapayData: any;
    };
  }> {
    const existing = await Retrait.findById(id);
    if (!existing) throw new NotFoundError("Retrait non trouvé.");
    if (existing.status !== "PENDING") throw new ConflictError(`Le retrait est déjà ${existing.status}.`);
    if (!existing.vendeurId) throw new ValidationError("L'identifiant du vendeur est requis.");

    const sellerId = existing.vendeurId!.toString();
    const retrait = await withWithdrawalReservation("vendeur:" + sellerId, async (session, balance) => {
      const current = await Retrait.findById(id).session(session);
      if (!current || current.type !== "vendeur" || String(current.vendeurId) !== sellerId ||
        current.status !== "PENDING" || current.payoutInitiationState || current.payoutId || current.payoutInitiationAt)
        throw new ConflictError("Le retrait est déjà en cours de traitement ou doit être rapproché.");
      const value = current.financialSnapshot;
      if (value && (value.baseCurrency !== balance.setting.baseCurrency || value.amount !== current.amount || value.currency !== current.currency))
        throw new ConflictError("Valeurs financières du retrait incohérentes.");
      // Calcul transitoire pour les anciennes demandes, sans écrire d'instantané historique.
      const baseAmount = value?.baseAmount ?? withdrawalValues(balance.setting, positiveAmount(current.amount),
        withdrawalCurrency(current.currency)).baseAmount;
      if (balance.available + 1e-8 < baseAmount) throw new ValidationError("Solde insuffisant pour ce retrait.");
      if (current.financialFeeSnapshot?.platformFeeBase) {
        const platform = await availableForReservation("cabunet", session);
        if (platform.available + 1e-8 < current.financialFeeSnapshot.platformFeeBase)
          throw new ValidationError("Solde Cabunets insuffisant pour sa part des frais.");
      }
      const walletBefore = balance.setting.convertFromBase(balance.available, current.currency);
      const reserved = await Retrait.findOneAndUpdate({
        _id: id, status: "PENDING" as const, payoutInitiationState: { $exists: false }, payoutId: { $exists: false }, payoutInitiationAt: { $exists: false },
      }, { $set: { payoutInitiationState: "starting", payoutInitiationAt: new Date(), soldeWalletAvant: walletBefore } },
      { returnDocument: "after", session });
      if (!reserved) throw new ConflictError("Le retrait a changé avant l'initiation.");
      return reserved;
    }, id);
    const currency = withdrawalCurrency(retrait.currency);
    const amount = positiveAmount(retrait.amount);
    const walletBefore = retrait.soldeWalletAvant!;

    let payoutResult: any;
    try {
      payoutResult = await cabupayPayoutService.initiatePayout({
        amount: amount.toString(), currency,
        phone: formatPhone(retrait.methodPayment?.number) || "",
        correspondent: retrait.correspondent || "",
        clientReference: String(retrait._id),
      });
    } catch (error) {
      // An HTTP timeout does not prove the provider rejected the payout. Keep
      // the reservation and never re-initiate automatically.
      await Retrait.updateOne({ _id: retrait._id, status: "PENDING", payoutInitiationState: "starting" }, {
      $set: { payoutInitiationState: "unknown", updatedAt: new Date() },
      });
      throw error;
    }

    const providerData = payoutResult?.data?.pawaResponse || payoutResult?.data || {};
    const status = String(payoutResult?.data?.status || providerData?.status || "").toUpperCase();
    const payoutId = payoutResult?.data?.payoutId || providerData?.payoutId;
    const reportedAmount = providerData?.amount;
    const reportedCurrency = providerData?.currency;
    const amountMismatch = reportedAmount !== undefined && Number(reportedAmount) !== amount;
    const currencyMismatch = reportedCurrency !== undefined && String(reportedCurrency).toUpperCase() !== currency;
    const definitiveFailure = (status === "REJECTED" && payoutResult?.data?.resolution === "initiation_rejected") ||
      (status === "FAILED" && payoutResult?.data?.resolution === "provider_final");
    const accepted = ["ACCEPTED", "PROCESSING", "ENQUEUED", "IN_RECONCILIATION", "COMPLETED"].includes(status) && payoutResult?.success !== false;
    const now = new Date();
    const set: Record<string, any> = { soldeWalletAvant: walletBefore, updatedAt: now };
    if (payoutId) set.payoutId = String(payoutId);
    let unset: Record<string, 1> | undefined;
    if (amountMismatch || currencyMismatch || (!accepted && !definitiveFailure)) {
      set.payoutInitiationState = "unknown";
    } else if (definitiveFailure) {
      set.status = "REJECTED";
      set.rejectReason = providerData?.failureReason?.failureMessage || payoutResult?.message || "Retrait rejeté";
      set.businessNotification = { state: "pending", nextAt: now, attempts: 0 };
      unset = { payoutInitiationState: 1 };
    } else {
      set.status = "ACCEPTED";
      set.payoutInitiationState = "accepted";
    }
    const update: any = { $set: set };
    if (unset) update.$unset = unset;
    const updated = await Retrait.findOneAndUpdate({
      _id: retrait._id, status: "PENDING", payoutInitiationState: "starting",
    }, update, { returnDocument: "after" });
    const current = updated || await Retrait.findById(retrait._id);
    if (!current) throw new NotFoundError("Retrait non trouvé.");
    if (amountMismatch || currencyMismatch) {
      throw new ConflictError("Les données de montant ou de devise du payout doivent être rapprochées.");
    }
    if (!accepted && !definitiveFailure) {
      throw new ConflictError("Le résultat du payout est incertain ; aucune nouvelle initiation ne sera faite automatiquement.");
    }

    return {
      success: current.status === "ACCEPTED" || current.status === "COMPLETED",
      data: {
        retrait: current,
        status,
        pawapayData: payoutResult?.data?.pawaResponse,
      },
    };
  },

  async updateRetrait(id: string, data: Partial<IRetrait>, quoteId?: string): Promise<IRetrait | null> {
    const existingRetrait = await Retrait.findById(id);
    if (!existingRetrait) throw new NotFoundError("Retrait non trouvé.");
    if (existingRetrait.financialFeeSnapshot || (await activePolicy())?.policy.withdrawal)
      throw new ConflictError("Les conditions financières sont figées. Annulez la demande avant d’en créer une nouvelle.");
    if (existingRetrait.status !== "PENDING" || existingRetrait.payoutInitiationState || existingRetrait.payoutId) {
      throw new ConflictError("Une demande de retrait déjà engagée ne peut plus être modifiée.");
    }
    const allowed = new Set(["amount", "currency", "methodPayment", "correspondent"]);
    if (Object.keys(data).some(key => !allowed.has(key))) throw new ValidationError("Champs de modification non autorisés.");
    const amount = data.amount === undefined ? existingRetrait.amount : positiveAmount(data.amount);
    const currency = withdrawalCurrency(data.currency || existingRetrait.currency);
    const changed = amount !== existingRetrait.amount || currency !== existingRetrait.currency;
    if ((changed || !existingRetrait.financialSnapshot) && !quoteId)
      throw new ConflictError("Confirmez les nouvelles conditions du retrait.");
    const setting = await Setting.getDefault();
    const quoted = quoteId ? withdrawalValues(setting, amount, currency, quoteId) : undefined;
    const financialSnapshot = changed || !existingRetrait.financialSnapshot ? quoted : existingRetrait.financialSnapshot;
    const sellerId = existingRetrait.vendeurId;
    let walletBefore: number | undefined;
    if (sellerId) {
      const walletInfo = await walletService.getWalletDisponible(sellerId.toString());
      const amountInBase = financialSnapshot!.baseAmount;
      if (walletInfo.totalInBase.wallet < amountInBase) throw new ValidationError("Solde insuffisant pour ce retrait.");
      walletBefore = setting.convertFromBase(walletInfo.totalInBase.wallet, currency);
    }
    const set: Record<string, any> = { ...data, amount, currency, financialSnapshot, updatedAt: new Date() };
    if (walletBefore !== undefined) {
      set.soldeWalletAuMomentDemande = walletBefore;
      set.soldeWalletApresPrevu = walletBefore - amount;
    }
    const updated = await Retrait.findOneAndUpdate({
      _id: id, status: "PENDING" as const, payoutInitiationState: { $exists: false }, payoutId: { $exists: false },
    }, { $set: set }, { returnDocument: "after" }).populate('vendeur');
    if (!updated) throw new ConflictError("La demande a changé pendant sa modification.");
    return updated;
  },

  async deleteRetrait(id: string): Promise<IRetrait | null> {
    const filter = {
      _id: id, status: "PENDING" as const, payoutInitiationState: { $exists: false }, payoutId: { $exists: false },
    };
    const existing = await Retrait.findOne(filter);
    if (!existing) return null;
    const deleted = await Retrait.deleteOne(filter);
    return deleted.deletedCount === 1 ? existing : null;
  },

  async deleteManyRetraits(ids: string[]): Promise<any> {
    return await Retrait.deleteMany({
      _id: { $in: ids }, status: "PENDING", payoutInitiationState: { $exists: false }, payoutId: { $exists: false },
    });
  },

  async getRetraitsByVendeur(vendeurId: string): Promise<IRetrait[]> {
    return await Retrait.find({ vendeurId }).populate('vendeur').sort({ createdAt: -1 });
  },

  async getRetraitsByStatus(status: string): Promise<IRetrait[]> {
    return await Retrait.find({ status: status as IRetrait["status"] }).populate('vendeur').sort({ createdAt: -1 });
  },

  async getRetraitsByDateRange(startDate: Date, endDate: Date): Promise<IRetrait[]> {
    return await Retrait.find({
      createdAt: { $gte: startDate, $lte: endDate },
    }).populate('vendeur').sort({ createdAt: -1 });
  },

  async getTodayRetraits(): Promise<IRetrait[]> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    return await Retrait.find({
      createdAt: { $gte: today, $lt: tomorrow },
    }).populate('vendeur').sort({ createdAt: -1 });
  },

  async getStats(): Promise<any> {
    const stats = await Retrait.aggregate([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          totalAmount: { $sum: "$amount" },
        },
      },
    ]);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const todayRetraits = await Retrait.find({
      createdAt: { $gte: today, $lt: tomorrow },
    }).populate('vendeur');

    const todayTotal = todayRetraits
      .filter((r) => r.status === "COMPLETED")
      .reduce((sum, r) => sum + r.amount, 0);

    return {
      stats,
      todayCount: todayRetraits.length,
      todayTotal,
    };
  },

  async rejectRetrait(id: string, reason: string): Promise<IRetrait | null> {
    return await Retrait.findOneAndUpdate({
      _id: id, status: "PENDING" as const, payoutInitiationState: { $exists: false }, payoutId: { $exists: false },
    }, { $set: { status: "REJECTED", rejectReason: reason, rejectedAt: new Date(), updatedAt: new Date() } }, { returnDocument: "after" }).populate('vendeur');
  },

  async createRetraitCabunet(data: Partial<IRetrait>, requestKey?: string, actorId?: string, feeQuoteId?: string): Promise<{
    success: boolean;
    data: {
      retrait: IRetrait;
      status: string;
      pawapayData: any;
    };
  }> {
    const amount = positiveAmount(data.amount);
    const currency = withdrawalCurrency(data.currency);
    if (requestKey !== undefined && !/^[A-Za-z0-9_-]{16,100}$/.test(requestKey))
      throw new ValidationError("Référence de retrait invalide.");
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const requestKeyHash = requestKey ? hash(requestKey) : undefined;
    const fingerprintFields = [amount, currency, data.methodPayment, data.correspondent || ""];
    const requestFingerprint = hash(JSON.stringify(actorId ? ["cabunet", actorId, ...fingerprintFields] : fingerprintFields));
    if (requestKeyHash) await Retrait.init();
    const replay = async (session?: import("mongoose").ClientSession) => {
      const prior = await Retrait.findOne({ requestKeyHash }).select("+requestFingerprint").session(session || null);
      if (!prior) return null;
      if (prior.requestFingerprint !== requestFingerprint) throw new ConflictError("Cette référence correspond à un autre retrait.");
      return prior;
    };
    if (requestKeyHash) {
      const prior = await replay();
      if (prior) return { success: ["ACCEPTED", "COMPLETED"].includes(prior.status), data: { retrait: prior, status: prior.status, pawapayData: null } };
    }
    await Setting.getDefault();
    const reservation = await withWithdrawalReservation("cabunet", async (session, balance) => {
      if (requestKeyHash) {
        const prior = await replay(session);
        if (prior) return { retrait: prior, replayed: true };
      }
      const feeQuote = (await withdrawalFeeQuote({ amount, currency, correspondent: data.correspondent, owner: "cabunet" })).quote;
      if ((feeQuote?.id || undefined) !== (feeQuoteId || undefined))
        throw new ConflictError("Les frais du retrait ont changé. Vérifiez les conditions avant de confirmer.");
      const transfer = Number(feeQuote?.transfer ?? amount);
      const debit = Number(feeQuote?.walletDebit ?? amount);
      const financialSnapshot = { ...withdrawalValues(balance.setting, debit, currency), amount: transfer };
      if (balance.available + 1e-8 < financialSnapshot.baseAmount)
        throw new ValidationError("Solde commission insuffisant pour ce retrait.");
      const [created] = await Retrait.create([{
        ...data, amount: transfer, currency, financialSnapshot,
        financialFeeSnapshot: feeQuote ? { ...feeQuote, platformFeeBase: 0 } : undefined,
        requestKeyHash, requestFingerprint: requestKeyHash ? requestFingerprint : undefined,
        type: "cabunet", status: "PENDING",
        soldeWalletAvant: balance.setting.convertFromBase(balance.available, currency),
        payoutInitiationState: "starting", payoutInitiationAt: new Date(),
      }], { session });
      return { retrait: created, replayed: false };
    });
    const retrait = reservation.retrait;
    if (reservation.replayed)
      return { success: ["ACCEPTED", "COMPLETED"].includes(retrait.status), data: { retrait, status: retrait.status, pawapayData: null } };

    let payoutResult: any;
    try {
      payoutResult = await cabupayPayoutService.initiatePayout({
        amount: String(retrait.amount), currency,
        phone: formatPhone(data.methodPayment?.number) || "",
        correspondent: data.correspondent || "",
        clientReference: String(retrait._id),
      });
    } catch (error) {
      await Retrait.updateOne({ _id: retrait._id, status: "PENDING", payoutInitiationState: "starting" }, {
        $set: { payoutInitiationState: "unknown", updatedAt: new Date() },
      });
      throw error;
    }

    const providerData = payoutResult?.data?.pawaResponse || payoutResult?.data || {};
    const status = String(payoutResult?.data?.status || providerData?.status || "").toUpperCase();
    const payoutId = payoutResult?.data?.payoutId || providerData?.payoutId;
    const amountMismatch = providerData?.amount !== undefined && Number(providerData.amount) !== Number(retrait.amount);
    const currencyMismatch = providerData?.currency !== undefined && String(providerData.currency).toUpperCase() !== currency;
    const definitiveFailure = (status === "REJECTED" && payoutResult?.data?.resolution === "initiation_rejected") ||
      (status === "FAILED" && payoutResult?.data?.resolution === "provider_final");
    const accepted = ["ACCEPTED", "PROCESSING", "ENQUEUED", "IN_RECONCILIATION", "COMPLETED"].includes(status) && payoutResult?.success !== false;
    const fields: Record<string, any> = { updatedAt: new Date() };
    if (payoutId) fields.payoutId = String(payoutId);
    let unset: Record<string, 1> | undefined;
    if (amountMismatch || currencyMismatch || (!accepted && !definitiveFailure)) {
      fields.payoutInitiationState = "unknown";
    } else if (definitiveFailure) {
      fields.status = "REJECTED";
      fields.rejectReason = providerData?.failureReason?.failureMessage || payoutResult?.message || "Retrait rejeté";
      unset = { payoutInitiationState: 1 };
    } else {
      fields.status = "ACCEPTED";
      fields.payoutInitiationState = "accepted";
    }
    const update: any = { $set: fields };
    if (unset) update.$unset = unset;
    const updated = await Retrait.findOneAndUpdate({
      _id: retrait._id, status: "PENDING", payoutInitiationState: "starting",
    }, update, { returnDocument: "after" });
    const current = updated || await Retrait.findById(retrait._id);
    if (!current) throw new NotFoundError("Retrait Cabunet introuvable.");
    if (amountMismatch || currencyMismatch) throw new ConflictError("Les données de montant ou de devise du payout doivent être rapprochées.");
    if (!accepted && !definitiveFailure) throw new ConflictError("Le résultat du payout est incertain ; aucune nouvelle initiation ne sera faite automatiquement.");

    return {
      success: current.status === "ACCEPTED" || current.status === "COMPLETED",
      data: {
        retrait: current,
        status,
        pawapayData: payoutResult.data.pawaResponse,
      },
    };
  },

  async getRetraitsCabunet(): Promise<IRetrait[]> {
    return await Retrait.find({ type: "cabunet" }).sort({ createdAt: -1 });
  },

  async getTotalRetraitsCabunet(): Promise<number> {
    const result = await Retrait.aggregate([
      { $match: { type: "cabunet", status: "COMPLETED" } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);
    return result[0]?.total || 0;
  },
};
