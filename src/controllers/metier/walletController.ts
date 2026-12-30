// controllers/WalletController.ts
import { Request, Response } from "express";
import { WalletService } from "../../services/metier/walletService";
import { Setting } from "../../models/Setting";
import { withdrawalQuote } from "../../services/metier/withdrawalAccounting";
import { CurrencyService } from "../../services/metier/currencyService";
import { cabupayBalanceService } from "../../services/providers/cabupayBalanceService";

const walletService = new WalletService();
const currencyService = new CurrencyService();

/**
 * GET /api/wallet/:vendeurId
 * Récupère le wallet en plusieurs devises
 */
export const getWallet = async (req: Request, res: Response) => {
  try {
    const { vendeurId } = req.params;

    const walletInfo = await walletService.getWalletDisponible(vendeurId);

    return res.status(200).json({
      success: true,
      data: walletInfo
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * GET /api/wallet/:vendeurId/check-retrait
 * Vérifie si un retrait est possible
 */
export const checkRetrait = async (req: Request, res: Response) => {
  try {
    const { vendeurId } = req.params;
    const { amount, currency } = req.body;

    const setting = await Setting.getDefault();
    const quote = withdrawalQuote(setting, String(currency || "CDF").toUpperCase());
    const wallet = await walletService.getWalletDisponible(vendeurId);
    if (wallet.legacyWithdrawalReviewRequired)
      return res.status(409).json({ success: false, message: "Un retrait historique doit être rapproché avant un nouveau retrait." });
    const maxRetirable = Math.floor((wallet.totalInBase.wallet * quote.rate + 1e-8) * 100) / 100;
    if (amount === 0) return res.json({ success: true, data: { ...quote, maxRetirable } });
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Le montant est requis et doit être supérieur à 0"
      });
    }

    const result = await walletService.peutRetirer(
      vendeurId,
      amount,
      currency || "CDF"
    );

    return res.status(200).json({
      success: true,
      data: { ...result, ...quote, maxRetirable }
    });
  } catch (error: any) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.isOperational ? error.message : "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * GET /api/wallet/settings/rates
 * Récupère les taux de change
 */
export const getExchangeRates = async (req: Request, res: Response) => {
  try {
    const setting = await currencyService.getSetting();

    return res.status(200).json({
      success: true,
      data: {
        baseCurrency: setting.baseCurrency,
        defaultDisplayCurrency: setting.defaultDisplayCurrency,
        rates: setting.exchangeRates
      }
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * PUT /api/wallet/settings/rates
 * Met à jour un taux de change (admin)
 */
export const updateExchangeRate = async (req: Request, res: Response) => {
  try {
    const { currency, rate } = req.body;
    const userId = (req as any).user?.id || "admin";

    if (!currency || !rate || rate <= 0) {
      return res.status(400).json({
        success: false,
        message: "La devise et le taux sont requis (taux > 0)"
      });
    }

    const setting = await currencyService.updateExchangeRate(
      currency.toUpperCase(),
      rate,
      userId
    );

    return res.status(200).json({
      success: true,
      message: `Taux de change mis à jour: 1 ${setting.baseCurrency} = ${rate} ${currency.toUpperCase()}`,
      data: {
        currency: currency.toUpperCase(),
        rate,
        updatedBy: setting.updatedBy,
        updatedAt: setting.updatedAt
      }
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * PUT /api/wallet/settings/default-currency
 * Met à jour la devise d'affichage par défaut (admin)
 */
export const updateDefaultDisplayCurrency = async (req: Request, res: Response) => {
  try {
    const { currency } = req.body;
    const userId = (req as any).user?.id || "admin";

    if (!currency) {
      return res.status(400).json({
        success: false,
        message: "La devise est requise"
      });
    }

    const setting = await currencyService.updateDefaultDisplayCurrency(
      currency.toUpperCase(),
      userId
    );

    return res.status(200).json({
      success: true,
      message: `Devise d'affichage par défaut: ${currency.toUpperCase()}`,
      data: {
        defaultDisplayCurrency: setting.defaultDisplayCurrency,
        updatedBy: setting.updatedBy,
        updatedAt: setting.updatedAt
      }
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * GET /api/wallet/all
 * Récupère les wallets de tous les vendeurs
 */
export const getAllWallets = async (req: Request, res: Response) => {
  try {
    const wallets = await walletService.getAllWallets();

    return res.status(200).json({
      success: true,
      data: wallets
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

export const getWalletsPage = async (req: Request, res: Response) => {
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    return res.status(400).json({ success: false, message: "Page invalide." });
  }
  try {
    const { wallets, pagination } = await walletService.getWalletsPage(page, limit);
    return res.json({ success: true, data: wallets, pagination });
  } catch {
    return res.status(500).json({ success: false, message: "Les portefeuilles sont momentanément indisponibles." });
  }
};

/**
 * GET /api/wallet/commission-solde
 * Récupère le solde commission de la plateforme
 */
export const getCabunetWallet = async (req: Request, res: Response) => {
  try {
    const solde = await walletService.getCabunetWallet(undefined, undefined, undefined, true);

    return res.status(200).json({
      success: true,
      data: solde
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * GET /api/wallet/pawapay/balances
 * Récupère tous les soldes PawaPay via Cabupay
 */
export const getPawaPayBalances = async (req: Request, res: Response) => {
  try {
    const balances = await cabupayBalanceService.getAllBalances();

    return res.status(200).json({
      success: true,
      data: balances
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * GET /api/wallet/pawapay/balances/:country
 * Récupère les soldes PawaPay pour un pays spécifique
 */
export const getPawaPayBalancesByCountry = async (req: Request, res: Response) => {
  try {
    const { country } = req.params;

    if (!country) {
      return res.status(400).json({
        success: false,
        message: "Le code pays est requis (ex: COD)"
      });
    }

    const balances = await cabupayBalanceService.getBalancesByCountry(country);

    return res.status(200).json({
      success: true,
      data: balances
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};

/**
 * GET /api/wallet/pawapay/balances/:country/:currency
 * Récupère le solde PawaPay d'une devise spécifique dans un pays
 */
export const getPawaPayBalanceByCurrency = async (req: Request, res: Response) => {
  try {
    const { country, currency } = req.params;

    if (!country || !currency) {
      return res.status(400).json({
        success: false,
        message: "Le code pays et la devise sont requis"
      });
    }

    const balance = await cabupayBalanceService.getBalanceByCurrency(country, currency);

    if (!balance) {
      return res.status(404).json({
        success: false,
        message: `Aucun wallet trouvé pour ${country} en ${currency}`
      });
    }

    return res.status(200).json({
      success: true,
      data: balance
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: "Impossible de traiter la demande pour le moment."
    });
  }
};
