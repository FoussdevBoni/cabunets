// services/WalletService.ts
import mongoose from "mongoose";
import { ClientSession } from "mongoose";
import { Order } from "../../models/Order";
import Retrait from "../../models/Retrait";
import { Setting, ISetting } from "../../models/Setting";
import { CurrencyService } from "./currencyService";
import User from "../../models/User";
import { Vendeur } from "../../models/Vendeur";
import { FinancialOpening } from "../../models/FinancialOpening";
import { withdrawalBase, reviewedWithdrawalBase } from "./withdrawalAccounting";
import { FinancialRefund, reservedRefundStates } from "../../models/FinancialRefund";
import { RefundAdjustment } from "../../models/RefundAdjustment";
import { historicalEffects, historicalReviewEnabled, unreviewedIncome } from "./historicalEffects";

export interface IWalletInfo {
  historical?: { signedBalance: number; adjustment: number; blocked: boolean; unreviewed: boolean; currency: string };
  legacyWithdrawalReviewRequired: boolean;
  vendeurId: string;
  vendeur?: {
    id: string;
    username?: string;
    email?: string;
    avatar?: string;
    whatsappNumber?: string;
  };
  commissionRate: number;
  ordersCount: number;
  retraitsCount: number;

  // Détail par devise
  details: {
    currency: string;
    ca: number;
    commission: number;
    net: number;
  }[];

  // Détail des retraits par devise
  retraitsDetails: {
    currency: string;
    total: number;
    count: number;
  }[];

  reservedRetraits: {
    currency: string;
    total: number;
    count: number;
  }[];

  // Résumé en devise de base
  totalInBase: {
    currency: string;
    ca: number;
    commission: number;
    net: number;
    retraits: number;
    reservedRetraits: number;
    reservedRefunds?: number;
    wallet: number;
  };

  // Résumé en devise d'affichage par défaut
  totalInDisplay: {
    currency: string;
    ca: number;
    commission: number;
    net: number;
    retraits: number;
    reservedRetraits: number;
    reservedRefunds?: number;
    wallet: number;
  };
}

export class WalletService {
  private currencyService: CurrencyService;

  constructor() {
    this.currencyService = new CurrencyService();
  }

  /**
   * Récupère le setting
   */
  async getSetting(session?: ClientSession) {
    if (session) {
      const setting = await Setting.findOne().sort({ _id: 1 }).session(session);
      if (!setting) throw new Error("Configuration financière absente.");
      return setting;
    }
    return await Setting.getDefault();
  }

  /**
   * Récupère le taux de commission
   */
  async getCommissionRate(): Promise<number> {
    const setting = await this.getSetting();
    return setting.commissionRate / 100;
  }

  /**
   * Récupère les informations d'un vendeur
   */
  async getVendeurInfos(vendeurId: string, session?: ClientSession): Promise<any> {
    const userQuery = () => User.findById(vendeurId).select("_id username email avatar role isVerified").session(session || null).lean();
    const sellerQuery = () => Vendeur.findById(vendeurId).select("_id whatsappNumber advantage photoUrls paymentAmount availability openingTime closingTime isOnline networks").session(session || null).lean();
    const [user, vendeur] = session ? [await userQuery(), await sellerQuery()] : await Promise.all([userQuery(), sellerQuery()]);

    return {
      id: vendeurId,
      username: user?.username,
      email: user?.email,
      avatar: user?.avatar,
      whatsappNumber: vendeur?.whatsappNumber,
    };
  }

  /**
   * Calcule le chiffre d'affaires par devise
   */
  async getChiffreAffaireParDevise(vendeurId: string): Promise<{
    details: { currency: string; total: number; count: number }[];
    total: number;
    count: number;
  }> {
    const result = await Order.aggregate([
      {
        $match: {
          vendeurId: vendeurId,
          status: { $in: ["COMPLETED", "DELIVERED"] }
        }
      },
      {
        $addFields: {
          currencySafe: {
            $cond: [
              { $or: [{ $eq: ["$currency", null] }, { $eq: ["$currency", ""] }] },
              "CDF",
              "$currency",
            ],
          },
        },
      },
      {
        $group: {
          _id: "$currencySafe",
          total: { $sum: "$price" },
          count: { $sum: 1 }
        }
      }
    ]);

    const details = result.map((group: any) => ({
      currency: group._id || "CDF",
      total: group.total,
      count: group.count
    }));

    const total = details.reduce((acc, d) => acc + d.total, 0);
    const count = details.reduce((acc, d) => acc + d.count, 0);

    return { details, total, count };
  }

  /**
   * Calcule le total des retraits PAR DEVISE
   * Fallback CDF si currency absent/vide
   */
  async getTotalRetraits(vendeurId: string, session?: ClientSession): Promise<{
    total: number;
    count: number;
    details: { currency: string; total: number; count: number }[];
  }> {
    // ✅ Vérifier si l'ID est un ObjectId valide
    if (!mongoose.Types.ObjectId.isValid(vendeurId)) {
      return { total: 0, count: 0, details: [] };
    }

    const result = await Retrait.aggregate([
      {
        $match: {
          vendeurId: new mongoose.Types.ObjectId(vendeurId),
          status: "COMPLETED",
        }
      },
      {
        // ✅ Fallback CDF si currency absent ou vide
        $addFields: {
          currencySafe: {
            $cond: [
              { $or: [{ $eq: ["$currency", null] }, { $eq: ["$currency", ""] }] },
              "CDF",
              "$currency",
            ],
          },
        },
      },
      {
        $group: {
          _id: "$currencySafe",
          total: { $sum: "$amount" },
          count: { $sum: 1 }
        }
      }
    ]).session(session || null);

    const details = result.map((g: any) => ({
      currency: g._id || "CDF",
      total: g.total,
      count: g.count
    }));

    const total = details.reduce((acc, d) => acc + d.total, 0);
    const count = details.reduce((acc, d) => acc + d.count, 0);

    return { total, count, details };
  }

  private async getReservedRetraits(query: Record<string, any>, session?: ClientSession) {
    return Retrait.find({
      ...query,
      $or: [
        { status: "ACCEPTED" },
        { status: "PENDING", payoutInitiationState: { $in: ["starting", "unknown", "accepted"] } },
        { status: "PENDING", payoutId: { $exists: true, $nin: [null, ""] } },
        { status: "PENDING", financialSnapshot: null },
      ],
    }).select("status payoutId payoutInitiationState amount currency type vendeurId financialSnapshot financialFeeSnapshot").session(session || null).lean();
  }

  /**
   * Calcule le wallet disponible (multi-devises)
   */
  async getWalletDisponible(vendeurId: string, excludeRetraitId?: string, session?: ClientSession): Promise<IWalletInfo> {
    const retraitQuery: Record<string, any> = { vendeurId: new mongoose.Types.ObjectId(vendeurId), type: { $ne: "cabunet" } };
    if (excludeRetraitId && mongoose.Types.ObjectId.isValid(excludeRetraitId)) {
      retraitQuery._id = { $ne: new mongoose.Types.ObjectId(excludeRetraitId) };
    }
    const reads = [
      () => this.getSetting(session),
      () => this.getTotalRetraits(vendeurId, session),
      () => this.getReservedRetraits(retraitQuery, session),
      () => this.getVendeurInfos(vendeurId, session),
      () => FinancialOpening.find({ vendeurId }).session(session || null).lean()
    ] as const;
    // MongoDB ne supporte pas les opérations parallèles dans une transaction.
    const [setting, retraitsInfo, reservedRetraits, vendeurInfos, openings] = session
      ? [await reads[0](), await reads[1](), await reads[2](), await reads[3](), await reads[4]()] as const
      : await Promise.all([reads[0](), reads[1](), reads[2](), reads[3](), reads[4]()] as const);
    const openingByOrder = new Map(openings.map(line => [String(line.orderId), line]));

    const baseCurrency = setting.baseCurrency;
    const displayCurrency = setting.defaultDisplayCurrency;
    const orders = await Order.find({ vendeurId, status: { $in: ["COMPLETED", "DELIVERED"] } })
      .select("_id price currency commercialSnapshot settlementSnapshot financialFeeSnapshot").session(session || null).lean();
    const grouped = new Map<string, { currency: string; ca: number; commission: number; net: number }>();
    let totalCaInBase = 0;
    let totalCommissionInBase = 0;
    let totalNetInBase = 0;
    for (const order of orders) {
      const currency = order.currency || "CDF";
      const opening = openingByOrder.get(String(order._id));
      // Legacy orders retain their existing calculation until an approved transition.
      const commercial = order.commercialSnapshot;
      const commission = opening?.commission ?? commercial?.commission ?? order.price * setting.commissionRate / 100;
      const net = opening?.sellerNet ?? (order.financialFeeSnapshot ? Number(order.financialFeeSnapshot.sellerNet) :
        commercial?.sellerNet ?? order.price - commission);
      const detail = grouped.get(currency) || { currency, ca: 0, commission: 0, net: 0 };
      detail.ca += order.price;
      detail.commission += commission;
      detail.net += net;
      grouped.set(currency, detail);
      const settlement = opening || order.settlementSnapshot;
      if (settlement && settlement.baseCurrency !== baseCurrency)
        throw new Error("Incompatible settlement base currency.");
      totalCaInBase += settlement?.baseAmount ?? setting.convertToBase(order.price, currency);
      totalCommissionInBase += settlement?.baseCommission ?? setting.convertToBase(commission, currency);
      totalNetInBase += settlement?.baseSellerNet ?? setting.convertToBase(net, currency);
    }
    const details = [...grouped.values()];

    let retraitsInBase = 0;
    const completed = await Retrait.find({ type: { $ne: "cabunet" }, vendeurId, status: "COMPLETED" }).session(session || null).lean();
    let legacyWithdrawalReviewRequired = false;
    for (const r of completed) {
      const reviewed = await reviewedWithdrawalBase(r, setting, session);
      if (reviewed === null) legacyWithdrawalReviewRequired = true;
      retraitsInBase += reviewed ?? withdrawalBase(r, setting);
    }

    let reservedRetraitsInBase = 0;
    const reservedByCurrency = new Map<string, { total: number; count: number }>();
    for (const retrait of reservedRetraits) {
      const currency = retrait.currency || "CDF";
      const amount = Number(retrait.amount) || 0;
      const reviewed = await reviewedWithdrawalBase(retrait, setting, session);
      if (reviewed === null) legacyWithdrawalReviewRequired = true;
      reservedRetraitsInBase += reviewed ?? withdrawalBase(retrait as any, setting);
      const previous = reservedByCurrency.get(currency) || { total: 0, count: 0 };
      reservedByCurrency.set(currency, { total: previous.total + amount, count: previous.count + 1 });
    }
    const reservedRetraitsDetails = [...reservedByCurrency].map(([currency, value]) => ({
      currency, total: value.total, count: value.count,
    }));

    const refundReserves: any[] = await FinancialRefund.find({ sellerId: vendeurId,
      state: { $in: reservedRefundStates } }).session(session || null).lean();
    const reservedRefunds = refundReserves.reduce((sum, r) => {
      if (r.baseCurrency !== baseCurrency) throw new Error("Devise de remboursement incompatible.");
      return sum + (r.allocation?.sellerReserve ?? r.sellerBase);
    }, 0);
    const adjustments: any[] = await RefundAdjustment.find({ sellerId: vendeurId }).session(session || null).lean();
    let adjustmentCredit = 0, adjustmentDebit = 0, pendingDebt = 0;
    for (const a of adjustments) {
      if (a.currency !== baseCurrency || a.feeConflict) throw new Error("Ajustement financier à vérifier.");
      adjustmentCredit += a.sellerCredit;
      adjustmentDebit += (a.sellerDebit || 0) + a.recovered + (a.pendingSellerFee || 0);
      pendingDebt += Math.max(0, a.debtInitial - a.recovered);
    }
    const historical = await historicalEffects("vendeur:" + vendeurId, baseCurrency, session);
    const signedBalance = Math.round((totalNetInBase - retraitsInBase - reservedRetraitsInBase - reservedRefunds +
      adjustmentCredit - adjustmentDebit - pendingDebt + historical.delta) * 100) / 100;
    const unreviewed = historicalReviewEnabled() && unreviewedIncome(orders, openingByOrder);
    const walletInBase = historical.blocked || unreviewed || (historicalReviewEnabled() && legacyWithdrawalReviewRequired)
      ? 0 : Math.max(signedBalance, 0);

    // 3. Convertir en devise d'affichage
    const totalCaInDisplay = setting.convertFromBase(totalCaInBase, displayCurrency);
    const totalCommissionInDisplay = setting.convertFromBase(totalCommissionInBase, displayCurrency);
    const totalNetInDisplay = setting.convertFromBase(totalNetInBase, displayCurrency);
    const retraitsInDisplay = setting.convertFromBase(retraitsInBase, displayCurrency);
    const reservedRetraitsInDisplay = setting.convertFromBase(reservedRetraitsInBase, displayCurrency);
    const walletInDisplay = setting.convertFromBase(walletInBase, displayCurrency);

    return {
      historical: { signedBalance, adjustment: historical.delta, blocked: historical.blocked || unreviewed ||
        (historicalReviewEnabled() && legacyWithdrawalReviewRequired), unreviewed, currency: baseCurrency },
      vendeurId,
      legacyWithdrawalReviewRequired,
      vendeur: vendeurInfos,
      commissionRate: setting.commissionRate,
      ordersCount: orders.length,
      retraitsCount: retraitsInfo.count,
      details,
      retraitsDetails: retraitsInfo.details,
      reservedRetraits: reservedRetraitsDetails,
      totalInBase: {
        currency: baseCurrency,
        ca: Math.round(totalCaInBase * 100) / 100,
        commission: Math.round(totalCommissionInBase * 100) / 100,
        net: Math.round(totalNetInBase * 100) / 100,
        retraits: Math.round(retraitsInBase * 100) / 100,
        reservedRetraits: Math.round(reservedRetraitsInBase * 100) / 100,
        reservedRefunds: Math.round(reservedRefunds * 100) / 100,
        wallet: Math.round(walletInBase * 100) / 100
      },
      totalInDisplay: {
        currency: displayCurrency,
        ca: Math.round(totalCaInDisplay),
        commission: Math.round(totalCommissionInDisplay),
        net: Math.round(totalNetInDisplay),
        retraits: Math.round(retraitsInDisplay),
        reservedRetraits: Math.round(reservedRetraitsInDisplay),
        reservedRefunds: setting.convertFromBase(reservedRefunds, displayCurrency),
        wallet: Math.round(walletInDisplay)
      }
    };
  }

  /**
   * Vérifie si un vendeur peut retirer un montant
   */
  async peutRetirer(
    vendeurId: string,
    montantDemande: number,
    currency: string = "CDF"
  ): Promise<{
    peut: boolean;
    walletDisponible: number;
    walletCurrency: string;
    message?: string;
    minAmount?: number;
    maxAmount?: number;
  }> {
    const [walletInfo, setting] = await Promise.all([
      this.getWalletDisponible(vendeurId),
      this.getSetting()
    ]);

    const montantInBase = setting.convertToBase(montantDemande, currency);
    const minInBase = setting.minWithdrawalAmount || 0;
    const maxInBase = setting.maxWithdrawalAmount || Infinity;

    if (montantInBase < minInBase) {
      const minInDisplay = setting.convertFromBase(minInBase, currency);
      return {
        peut: false,
        walletDisponible: walletInfo.totalInDisplay.wallet,
        walletCurrency: walletInfo.totalInDisplay.currency,
        message: `Montant minimum de retrait: ${Math.round(minInDisplay)} ${currency}`,
        minAmount: Math.round(minInDisplay)
      };
    }

    if (montantInBase > maxInBase) {
      const maxInDisplay = setting.convertFromBase(maxInBase, currency);
      return {
        peut: false,
        walletDisponible: walletInfo.totalInDisplay.wallet,
        walletCurrency: walletInfo.totalInDisplay.currency,
        message: `Montant maximum de retrait: ${Math.round(maxInDisplay)} ${currency}`,
        maxAmount: Math.round(maxInDisplay)
      };
    }

    if (walletInfo.totalInBase.wallet < montantInBase) {
      return {
        peut: false,
        walletDisponible: walletInfo.totalInDisplay.wallet,
        walletCurrency: walletInfo.totalInDisplay.currency,
        message: `Solde insuffisant. Disponible: ${Math.round(walletInfo.totalInDisplay.wallet)} ${walletInfo.totalInDisplay.currency}, Demandé: ${Math.round(montantDemande)} ${currency}`
      };
    }

    return {
      peut: true,
      walletDisponible: walletInfo.totalInDisplay.wallet,
      walletCurrency: walletInfo.totalInDisplay.currency
    };
  }

  /**
   * Calcule le montant net après commission (avec conversion)
   */
  async calculerMontantNet(
    montantBrut: number,
    currency: string
  ): Promise<{
    commission: number;
    net: number;
    commissionRate: number;
    currency: string;
  }> {
    const rate = await this.getCommissionRate();
    const commission = montantBrut * rate;
    const net = montantBrut - commission;

    return {
      commission,
      net,
      commissionRate: rate,
      currency
    };
  }

  /**
   * Récupère les wallets de tous les vendeurs avec leurs informations
   */
  async getAllWallets(session?: ClientSession): Promise<IWalletInfo[]> {
    const allVendeurs = await User.find({ role: "vendeur" }).select("_id").session(session || null).lean();
    return this.readWallets(allVendeurs.map(v => String(v._id)), session);
  }

  // Limit concurrent reads so a large seller list does not overload MongoDB.
  // Operations within a transaction must remain sequential.
  private async readWallets(ids: string[], session?: ClientSession): Promise<IWalletInfo[]> {
    const wallets: IWalletInfo[] = new Array(ids.length);
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const index = next++;
        wallets[index] = await this.getWalletDisponible(ids[index], undefined, session);
      }
    };
    await Promise.all(Array.from({ length: Math.min(session ? 1 : 5, ids.length) }, worker));
    return wallets;
  }

  async getWalletsPage(page: number, limit: number) {
    const [total, sellers] = await Promise.all([
      User.countDocuments({ role: "vendeur" }),
      User.find({ role: "vendeur" }).select("_id").sort({ _id: 1 })
        .skip((page - 1) * limit).limit(limit).lean(),
    ]);
    const wallets = await this.readWallets(sellers.map(v => String(v._id)));
    return { wallets, pagination: { page, limit, total, hasMore: page * limit < total } };
  }

  /**
   * Récupère le wallet Cabunet (commission plateforme)
   */
  // Read only the fields needed for the platform commission on the admin screen.
  // Round per seller as getWalletDisponible does before adding the totals.
  private async generatedCommissionForDisplay(setting: ISetting): Promise<number> {
    const sellers = await User.find({ role: "vendeur" }).select("_id").lean();
    const ids = sellers.map(s => String(s._id));
    const [orders, openings] = await Promise.all([
      Order.find({ vendeurId: { $in: ids }, status: { $in: ["COMPLETED", "DELIVERED"] } })
        .select("_id vendeurId price currency commercialSnapshot settlementSnapshot").lean(),
      FinancialOpening.find({ vendeurId: { $in: ids } }).lean(),
    ]);
    const byOrder = new Map(openings.map(o => [String(o.orderId), o]));
    const bySeller = new Map<string, number>();
    for (const order of orders) {
      const opening = byOrder.get(String(order._id));
      const commission = opening?.commission ?? order.commercialSnapshot?.commission ?? order.price * setting.commissionRate / 100;
      const settlement = opening ?? order.settlementSnapshot;
      if (settlement && settlement.baseCurrency !== setting.baseCurrency) throw new Error("Incompatible settlement base currency.");
      const amount = settlement?.baseCommission ?? setting.convertToBase(commission, order.currency || "CDF");
      bySeller.set(order.vendeurId, (bySeller.get(order.vendeurId) ?? 0) + amount);
    }
    return [...bySeller.values()].reduce((sum, amount) => sum + Math.round(amount * 100) / 100, 0);
  }

  async getCabunetWallet(excludeRetraitId?: string, session?: ClientSession, suppliedWallets?: IWalletInfo[], displayOnly = false): Promise<{
    generee: number;
    retiree: number;
    reservee: number;
    disponible: number;
    currency: string;
    historical: { signedBalance: number; adjustment: number; blocked: boolean; unreviewed: boolean; currency: string };
  }> {
    const fastDisplay = displayOnly && !session && !suppliedWallets && !historicalReviewEnabled();
    const wallets = suppliedWallets ?? (fastDisplay ? [] : await this.getAllWallets(session));
    const setting = await this.getSetting(session);

    // Commission générée = somme des commissions calculées par vendeur
    const generee = fastDisplay ? await this.generatedCommissionForDisplay(setting) : wallets.reduce(
      (sum, w) => sum + w.totalInBase.commission,
      0
    );

    // ✅ Convertir chaque devise vers la devise d'affichage
    const displayCurrency = setting.defaultDisplayCurrency || "CDF";
    let retiree = 0;
    let legacyPlatformWithdrawal = false;
    const completed = await Retrait.find({ type: "cabunet", status: "COMPLETED" }).session(session || null).lean();
    for (const r of completed) {
      const reviewed = await reviewedWithdrawalBase(r, setting, session);
      if (reviewed === null) legacyPlatformWithdrawal = true;
      retiree += reviewed ?? withdrawalBase(r, setting);
    }

    const reservationQuery: Record<string, any> = { type: "cabunet" };
    if (excludeRetraitId && mongoose.Types.ObjectId.isValid(excludeRetraitId)) {
      reservationQuery._id = { $ne: new mongoose.Types.ObjectId(excludeRetraitId) };
    }
    const reservations = await this.getReservedRetraits(reservationQuery, session);
    let reservee = 0;
    for (const retrait of reservations) {
      const reviewed = await reviewedWithdrawalBase(retrait, setting, session);
      if (reviewed === null) legacyPlatformWithdrawal = true;
      reservee += reviewed ?? withdrawalBase(retrait as any, setting);
    }
    const feeWithdrawals = await Retrait.find({ type: "vendeur", "financialFeeSnapshot.platformFeeBase": { $gt: 0 } })
      .session(session || null).lean();
    const { isReserved } = await import("./withdrawalAccounting");
    for (const r of feeWithdrawals) {
      if (r.status === "COMPLETED") retiree += r.financialFeeSnapshot!.platformFeeBase;
      else if (isReserved(r)) reservee += r.financialFeeSnapshot!.platformFeeBase;
    }

    const refundReserves: any[] = await FinancialRefund.find({ state: { $in: reservedRefundStates } }).session(session || null).lean();
    for (const r of refundReserves) {
      if (r.baseCurrency !== setting.baseCurrency) throw new Error("Devise de remboursement incompatible.");
      reservee += r.allocation?.platformReserve ?? r.platformBase;
    }
    const adjustments: any[] = await RefundAdjustment.find().session(session || null).lean();
    for (const a of adjustments) {
      if (a.currency !== setting.baseCurrency || a.feeConflict) throw new Error("Ajustement financier à vérifier.");
      retiree += a.platformDebit - (a.platformCredit || 0);
      reservee += a.pendingPlatformFee || 0;
    }
    const historical = await historicalEffects("cabunet", setting.baseCurrency, session);
    const signedBalance = Math.round((generee - retiree - reservee + historical.delta) * 100) / 100;
    const unreviewed = historicalReviewEnabled() && (legacyPlatformWithdrawal ||
      wallets.some(w => w.historical?.unreviewed || w.legacyWithdrawalReviewRequired));
    const disponible = historical.blocked || unreviewed ? 0 : Math.max(signedBalance, 0);

    return {
      generee: setting.convertFromBase(generee, displayCurrency),
      retiree: setting.convertFromBase(retiree, displayCurrency),
      reservee: setting.convertFromBase(reservee, displayCurrency),
      disponible: setting.convertFromBase(disponible, displayCurrency),
      currency: displayCurrency,
      historical: { signedBalance, adjustment: historical.delta, blocked: historical.blocked || unreviewed,
        unreviewed, currency: setting.baseCurrency },
    };
  }

  /**
   * Vide le cache
   */
  invalidateCache(): void {
    this.currencyService.invalidateCache();
  }
}


export const walletService = new WalletService()
