import { getErrorDetails } from "../../utils/errorDetails";
// src/hooks/useReclamations.ts
import { dataService, QueryFilters } from '../../services/dataService'
import { useData } from '../data/useData'
import axios from 'axios'
import { API_URL } from '../../utils/api'
import { Reclamation } from '../../types/Reclamation'

export const baseService = dataService<Reclamation>('reclamations')

export const reclamationsService = {
    ...baseService,

    updateStatut: async (
        token: string,
        reclamationId: string,
        statut: Reclamation['statut']
    ): Promise<unknown> => {
        try {
            const response = await axios.put(
                `${API_URL}/reclamations/${reclamationId}/statut`,
                { statut },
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
                '[reclamationsService] Erreur updateStatut:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getTodayReclamations: async (token: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/reclamations/today`,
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
                '[reclamationsService] Erreur getTodayReclamations:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getReclamationsStats: async (token: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/reclamations/stats`,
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
                '[reclamationsService] Erreur getReclamationsStats:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getReclamationsByClient: async (token: string, clientId: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/reclamations?clientId=${clientId}`,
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
                '[reclamationsService] Erreur getReclamationsByClient:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },

    getReclamationsByStatut: async (token: string, statut: string): Promise<unknown> => {
        try {
            const response = await axios.get(
                `${API_URL}/reclamations?statut=${statut}`,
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
                '[reclamationsService] Erreur getReclamationsByStatut:',
                requestErrorDetails?.response?.data || requestErrorDetails.message
            )
            throw error
        }
    },
}

interface Props {
    filters?: QueryFilters
}

export default function useReclamations({ filters }: Props) {
    return useData<Reclamation>(reclamationsService, filters)
}