import { getErrorDetails } from "../utils/errorDetails";
import axios from "axios";
import { API_URL } from "../utils/api";
import { Order } from "../utils/database";
import { dataService, QueryFilters } from "./dataService";
import { alertError } from "../helpers/alertError";

export interface PredictCorrespondentResponse {
  success: boolean;
  data: {
    correspondent: string;
    country: string;
  };
}

export interface InitiatePaymentPayload {
  appId: string;
  clientReference: string;
  amount: string;
  currency: string;
  phone: string;
  correspondent: string;
  country: string;
  callbackUrl: string;
  description?: string;
}

export interface InitiatePaymentResponse {
  success: boolean;
  message: string;
  data: {
    depositId: string;
    status: string;
    pawaResponse?: unknown;
  };
}

export interface OrdersListFilters extends QueryFilters {
  page?: number;
  limit?: number;
  status?: string;
  vendeurId?: string;
  clientId?: string;
  network?: string;
  search?: string;
  day?: boolean;
  week?: boolean;
  month?: boolean;
  year?: boolean;
  startDate?: string;
  endDate?: string;
}

export interface OrdersListResponse {
  data: (Order & { id: string })[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface OrdersStats {
  total: number;
  pending: number;
  completed: number;
  delivered: number;
  failed: number;
  whatsappPending: number;
  ca: number;
}

export interface OrderStatusResponse {
  status: Order["status"];
  order: Order | null;
  depositExistence?: string;
  depositPaymentStatus?: string;
}

export interface DepositResponse {
  status: string;
  data?: {
    depositId: string;
    status: string;
    amount: string;
    currency: string;
    country: string;
    payer?: { type: string; accountDetails: { phoneNumber: string; provider: string } };
    customerMessage?: string;
    created?: string;
    failureReason?: { failureMessage: string; failureCode: string };
    [key: string]: unknown;
  };
}

// ============================================================
// BASE SERVICE (dataService générique)
// ============================================================

export const baseService = dataService<Order>("orders");

// ============================================================
// ORDERS SERVICE
// ============================================================

export const orderService = {
  ...baseService,
  async create(data: Partial<Order>, token?: string, requestKey?: string) {
    const response = await axios.post<{ success: boolean; message: string; order: Order }>(API_URL + "/orders", data, { headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(requestKey ? { "Idempotency-Key": requestKey } : {}),
    } });
    return response.data;
  },

  // ----------------------------------------------------------
  // 1. Détecter l'opérateur (Correspondent) à partir du numéro
  // ----------------------------------------------------------
  predictCorrespondent: async (
    phoneNumber: string
  ): Promise<PredictCorrespondentResponse> => {
    try {
      const response = await axios.post<PredictCorrespondentResponse>(
        `${API_URL}/payments/predict-correspondent`,
        { phoneNumber }
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur predictCorrespondent:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw new Error(
        requestErrorDetails?.response?.data?.error || "Impossible de détecter l'opérateur"
      );
    }
  },

  // ----------------------------------------------------------
  // 2. Initier un paiement mobile money
  // ----------------------------------------------------------
  initiatePayment: async (
    payload: InitiatePaymentPayload
  ): Promise<InitiatePaymentResponse> => {
    try {
      const response = await axios.post<InitiatePaymentResponse>(
        `${API_URL}/payments/initiate-payment`,
        payload
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur initiatePayment:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw new Error(
        requestErrorDetails?.response?.data?.error || "Erreur lors de l'initiation du paiement"
      );
    }
  },

  // ----------------------------------------------------------
  // 3. Vérifier le statut d'un paiement
  // ----------------------------------------------------------
  getPaymentStatus: async (referenceOrId: string): Promise<unknown> => {
    try {
      const response = await axios.get(
        `${API_URL}/payments/payment-status/${referenceOrId}`
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur getPaymentStatus:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw new Error(
        requestErrorDetails?.response?.data?.error || "Échec de la récupération du statut"
      );
    }
  },

  // ----------------------------------------------------------
  // 4. Sync order status (public)
  // ----------------------------------------------------------
  syncOrderStatus: async (orderId: string, trackingKey: string | null): Promise<OrderStatusResponse> => {
    try {
      const response = await axios.get<OrderStatusResponse>(
        `${API_URL}/orders/sync-status/${orderId}`,
        { headers: trackingKey ? { "X-Order-Tracking-Key": trackingKey } : {} }
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur syncOrderStatus:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw new Error(
        requestErrorDetails?.response?.data?.error || "Échec de la récupération du statut"
      );
    }
  },

  // ----------------------------------------------------------
  // 5. Traiter une commande (auth)
  // ----------------------------------------------------------
  traitOrder: async (token: string, orderId: string): Promise<OrderStatusResponse> => {
    try {
      const response = await axios.get<OrderStatusResponse>(
        `${API_URL}/orders/trait-order/${orderId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur traitOrder:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw error;
    }
  },

  // ----------------------------------------------------------
  // 6. Livrer une commande (auth)
  // ----------------------------------------------------------
  deliverOrder: async (token: string, orderId: string): Promise<{ success: boolean; message?: string; error?: string; order?: Order } | undefined> => {
    if (!token || !orderId) {
      alertError("Une erreur s'est produite. Veuillez vous reconnecter");
      return;
    }
    try {
      const response = await axios.get<{ success: boolean; message?: string; error?: string; order?: Order }>(
        `${API_URL}/orders/deliver-order/${orderId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur deliverOrder:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw error;
    }
  },

  // ----------------------------------------------------------
  // 7. Récupérer un dépôt (auth)
  // ----------------------------------------------------------
  getDeposit: async (token: string, depositId: string): Promise<DepositResponse> => {
    try {
      const response = await axios.get<DepositResponse>(
        `${API_URL}/payments/deposit/${depositId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur getDeposit:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw error;
    }
  },

  // ----------------------------------------------------------
  // 8. Envoyer les WhatsApp en attente
  // ----------------------------------------------------------
  sendPendingWhatsApp: async (token: string) => {
    try {
      const response = await axios.get(
        `${API_URL}/orders/whatsapp/send-pending`,
        {
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      return response.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(`[ordersService] Erreur sendPendingWhatsApp:`, requestErrorDetails.response);
      throw error;
    }
  },

  // ----------------------------------------------------------
  // 9. 🆕 Liste paginée + filtres étendus
  // ----------------------------------------------------------
  getAllPaginated: async (
    filters: OrdersListFilters = {},
    token?: string
  ): Promise<OrdersListResponse> => {
    try {
      const params: Record<string, unknown> = {};
      Object.entries(filters).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== "") params[k] = v;
      });

      const res = await axios.get(`${API_URL}/orders`, {
        params,
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });

      const raw = res.data;
      const data = Array.isArray(raw?.data)
        ? raw.data.map((doc: Order & { _id: string }) => ({ ...doc, id: doc._id }))
        : [];

      return {
        data,
        total: raw?.total ?? data.length,
        page: raw?.page ?? 1,
        limit: raw?.limit ?? data.length,
        totalPages: raw?.totalPages ?? 1,
      };
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      
      console.error(
        "[ordersService] Erreur getAllPaginated:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw error;
    }
  },

  // ----------------------------------------------------------
  // 10. 🆕 Stats (mêmes filtres que la liste)
  // ----------------------------------------------------------
  getStats: async (
    filters: OrdersListFilters = {},
    token?: string
  ): Promise<OrdersStats> => {
    try {
      // page/limit inutiles pour les stats
      const rest = Object.fromEntries(Object.entries(filters).filter(([key]) => key !== "page" && key !== "limit"));
      const params: Record<string, unknown> = {};
      Object.entries(rest).forEach(([k, v]) => {
        if (v !== undefined && v !== null && v !== "") params[k] = v;
      });

      const res = await axios.get(`${API_URL}/orders/stats`, {
        params,
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      return res.data;
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      console.error(
        "[ordersService] Erreur getStats:",
        requestErrorDetails?.response?.data || requestErrorDetails.message
      );
      throw error;
    }
  },
};
