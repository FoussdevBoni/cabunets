import { getErrorDetails } from "../../utils/errorDetails";
// src/hooks/useRetraits.ts
import { dataService, QueryFilters } from '../../services/dataService'
import { useData } from '../data/useData'
import axios from 'axios'
import { API_URL } from '../../utils/api'
import { BaseRetrait, Retrait, RetraitInitiationResponse } from '../../types/Retrait'

interface RetraitActionResponse {
    success: boolean
    message?: string
    retrait?: Retrait
}

export const baseService = dataService<Retrait>('retraits')

export const retraitsService = {
    ...baseService,

    createSellerWithdrawal: async (data: Partial<Retrait> & { quoteId: string }, token: string, requestKey: string) => {
        const response = await axios.post(`${API_URL}/retraits`, data, {
            headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": requestKey },
        });
        return response.data;
    },

    checkStatus: async (token: string, id: string) => {
        const response = await axios.post(`${API_URL}/retraits/${id}/check-status`, {}, {
            headers: { Authorization: `Bearer ${token}` },
        });
        return response.data;
    },

    traitRetrait: async (
        token: string,
        retraitId: string,
        status: Retrait['status']
    ): Promise<unknown> => {
        try {
            const response = await axios.patch(
                `${API_URL}/retraits/trait-retrait/${retraitId}`,
                {
                    status,
                },
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur traitRetrait:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    retirerCommission: async (data: BaseRetrait, token: string, requestKey: string): Promise<RetraitInitiationResponse> => {
        try {
            const response = await axios.post(
                `${API_URL}/retraits/retirer-commission`,
                data,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                        "Idempotency-Key": requestKey,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur retirerCommission:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    validateRetrait: async (
        token: string,
        retraitId: string
    ): Promise<RetraitActionResponse> => {
        try {
            const response = await axios.put<RetraitActionResponse>(
                `${API_URL}/retraits/${retraitId}/validate`,
                {},
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur validateRetrait:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    rejectRetrait: async (
        token: string,
        retraitId: string,
        reason: string
    ): Promise<RetraitActionResponse> => {
        try {
            const response = await axios.put<RetraitActionResponse>(
                `${API_URL}/retraits/${retraitId}/reject`,
                { reason },
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur rejectRetrait:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getTodayRetraits: async (token: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/retraits/today`,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur getTodayRetraits:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getRetraitsStats: async (token: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/retraits/stats`,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur getRetraitsStats:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getPayout: async (token: string, referenceOrId: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/retraits/payout/${referenceOrId}`,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur getPayout:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getPayoutDirect: async (token: string, payoutId: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/retraits/payout/direct/${payoutId}`,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur getPayoutDirect:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    resendPayoutCallback: async (token: string, payoutId: string): Promise<RetraitActionResponse> => {
        try {
            const response = await axios.post<RetraitActionResponse>(
                `${API_URL}/retraits/resend-callback`,
                { payoutId },
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                    },
                }
            )

            return response.data
        } catch (error: unknown) {
          const requestErrorDetails = getErrorDetails(error);
            console.error(
                '[retraitsService] Erreur resendPayoutCallback:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },
}

interface Props {
    filters?: QueryFilters
}

export default function useRetraits({ filters }: Props) {
    return useData<Retrait>(retraitsService, filters)
}
