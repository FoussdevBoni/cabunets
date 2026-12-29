import { getErrorDetails } from "../utils/errorDetails";
// services/walletService.ts
import axios from "axios";
import { API_URL } from "../utils/api";

const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

export const walletService = {
  /**
   * Récupère le wallet d'un vendeur
   */
  async getWallet(vendeurId: string, token: string) {
    try {
      const response = await axios.get(`${API_URL}/wallet/${vendeurId}`, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère les wallets de tous les vendeurs
   */
  async getAllWallets(token: string) {
    try {
      const response = await axios.get(`${API_URL}/wallet/all`, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Vérifie si un retrait est possible
   */
  async verifierRetrait(vendeurId: string, amount: number, token: string, currency: string = "CDF") {
    try {
      const response = await axios.post(`${API_URL}/wallet/${vendeurId}/check-retrait`, {
        amount,
        currency
      }, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère les taux de change
   */
  async getExchangeRates(token: string) {
    try {
      const response = await axios.get(`${API_URL}/wallet/settings/rates`, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Met à jour un taux de change (admin)
   */
  async updateExchangeRate(currency: string, rate: number, token: string) {
    try {
      const response = await axios.put(`${API_URL}/wallet/settings/rates`, {
        currency,
        rate
      }, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Met à jour la devise d'affichage par défaut (admin)
   */
  async updateDefaultCurrency(currency: string, token: string) {
    try {
      const response = await axios.put(`${API_URL}/wallet/settings/default-currency`, {
        currency
      }, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère l'évolution du CA par période
   */
  async getCAEvolution(vendeurId: string, token: string, periode: "day" | "week" | "month" = "month") {
    try {
      const response = await axios.get(`${API_URL}/wallet/${vendeurId}/evolution`, {
        ...auth(token), params: { periode }
      });
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère l'historique des retraits d'un vendeur
   */
  async getHistoriqueRetraits(vendeurId: string, token: string, limit: number = 50) {
    try {
      const response = await axios.get(`${API_URL}/wallet/${vendeurId}/historique`, {
        ...auth(token), params: { limit }
      });
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère le solde commission de la plateforme
   */
  async getCabunetWallet(token: string) {
    try {
      const response = await axios.get(`${API_URL}/wallet/cabunet`, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère tous les soldes PawaPay
   */
  async getPawaPayBalances(token: string) {
    try {
      const response = await axios.get(`${API_URL}/wallet/pawapay/balances`, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère les soldes PawaPay pour un pays spécifique
   */
  async getPawaPayBalancesByCountry(country: string, token: string) {
    try {
      const response = await axios.get(`${API_URL}/wallet/pawapay/balances/${country}`, auth(token));
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },

  /**
   * Récupère le solde PawaPay d'une devise spécifique dans un pays
   */
  async getPawaPayBalanceByCurrency(country: string, currency: string, token: string) {
    try {
      const response = await axios.get(
        `${API_URL}/wallet/pawapay/balances/${country}/${currency}`,
        auth(token)
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      throw requestErrorDetails.response?.data || requestErrorDetails.message;
    }
  },
};
