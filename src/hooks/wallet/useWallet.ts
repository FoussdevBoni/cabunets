import { getErrorDetails } from "../../utils/errorDetails";
// hooks/useWallet.ts
import { useState, useCallback, useEffect } from 'react';
import { walletService } from '../../services/walletService';
import useToken from '../auth/useToken';
import { useAuth } from '../auth/useAuth';

export interface IWalletInfo {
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
  details: {
    currency: string;
    ca: number;
    commission: number;
    net: number;
  }[];
  totalInBase: {
    currency: string;
    ca: number;
    commission: number;
    net: number;
    retraits: number;
    wallet: number;
  };
  totalInDisplay: {
    currency: string;
    ca: number;
    commission: number;
    net: number;
    retraits: number;
    wallet: number;
  };
}

export interface ICabunetWallet {
  generee: number;
  retiree: number;
  disponible: number;
  currency: string;
}

export interface IPawaPayBalance {
  country: string;
  balance: string;
  currency: string;
}

interface IUseWalletReturn {
  wallet: IWalletInfo | null;
  wallets: IWalletInfo[];
  cabunetWallet: ICabunetWallet | null;
  pawaPayBalances: IPawaPayBalance[];
  pawaPayBalance: IPawaPayBalance | null;
  loading: boolean;
  error: string | null;
  getWallet: (vendeurId: string) => Promise<void>;
  getCabunetWallet: () => Promise<void>;
  getAllWallets: () => Promise<void>;
  getPawaPayBalances: () => Promise<void>;
  getPawaPayBalancesByCountry: (country: string) => Promise<void>;
  getPawaPayBalanceByCurrency: (country: string, currency: string) => Promise<void>;
  verifierRetrait: (vendeurId: string, amount: number, currency?: string) => Promise<unknown>;
  getCAEvolution: (vendeurId: string, periode?: "day" | "week" | "month") => Promise<unknown>;
  getHistoriqueRetraits: (vendeurId: string, limit?: number) => Promise<unknown>;
  clearError: () => void;
}

export default function useWallet(): IUseWalletReturn {
  const { token } = useToken();
  const { user } = useAuth();
  const [wallet, setWallet] = useState<IWalletInfo | null>(null);
  const [wallets, setWallets] = useState<IWalletInfo[]>([]);
  const [cabunetWallet, setCabunetWallet] = useState<ICabunetWallet | null>(null);
  const [pawaPayBalances, setPawaPayBalances] = useState<IPawaPayBalance[]>([]);
  const [pawaPayBalance, setPawaPayBalance] = useState<IPawaPayBalance | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const getWallet = useCallback(async (vendeurId: string) => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getWallet(vendeurId, token);
      setWallet(response.data);
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement du wallet');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getCabunetWallet = useCallback(async () => {
    setLoading(true);
    setError(null);

    console.log("Je tourne bro")
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getCabunetWallet(token);
      setCabunetWallet(response.data);
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement du solde de commissions');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getAllWallets = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getAllWallets(token);
      setWallets(response.data);
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement des wallets');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getPawaPayBalances = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getPawaPayBalances(token);
      setPawaPayBalances(response?.data?.data?.balances || []);
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement des soldes PawaPay');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getPawaPayBalancesByCountry = useCallback(async (country: string) => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getPawaPayBalancesByCountry(country, token);
      setPawaPayBalances(response.data);
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement des soldes PawaPay');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getPawaPayBalanceByCurrency = useCallback(async (country: string, currency: string) => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getPawaPayBalanceByCurrency(country, currency, token);
      setPawaPayBalance(response.data);
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement du solde PawaPay');
    } finally {
      setLoading(false);
    }
  }, [token]);

  const verifierRetrait = useCallback(async (vendeurId: string, amount: number, currency: string = "CDF") => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.verifierRetrait(vendeurId, amount, token, currency);
      return response.data;
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors de la vérification du retrait');
      throw err;
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getCAEvolution = useCallback(async (vendeurId: string, periode: "day" | "week" | "month" = "month") => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getCAEvolution(vendeurId, token, periode);
      return response.data;
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement de l\'évolution');
      throw err;
    } finally {
      setLoading(false);
    }
  }, [token]);

  const getHistoriqueRetraits = useCallback(async (vendeurId: string, limit: number = 50) => {
    setLoading(true);
    setError(null);
    try {
      if (!token) throw new Error("Session expirée.");
      const response = await walletService.getHistoriqueRetraits(vendeurId, token, limit);
      return response.data;
    } catch (err: unknown) {
      const requestErrorDetails = getErrorDetails(err);
      setError(requestErrorDetails.message || 'Erreur lors du chargement de l\'historique');
      throw err;
    } finally {
      setLoading(false);
    }
  }, [token]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  useEffect(() => {
    if (user?.role !== "admin") return;
    getCabunetWallet();
    getPawaPayBalances();
    getAllWallets();
  }, [user?.role, getCabunetWallet, getAllWallets, getPawaPayBalances])

  return {
    wallet,
    wallets,
    cabunetWallet,
    pawaPayBalances,
    pawaPayBalance,
    loading,
    error,
    getWallet,

    getCabunetWallet,
    getAllWallets,
    getPawaPayBalances,
    getPawaPayBalancesByCountry,
    getPawaPayBalanceByCurrency,
    verifierRetrait,
    getCAEvolution,
    getHistoriqueRetraits,
    clearError
  };
}
