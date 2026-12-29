import { Vendeur } from "../utils/database";
import { BackendData } from "./core/BackendData";

export interface BaseRetrait {
    feeQuoteId?: string;
    vendeurId?: string;
    amount: number;
    soldeWalletAvant?: number;
    soldeWalletApres?: number
    type: 'cabunet' | 'vendeur';

    methodPayment: {
        type: "Momo" | "Bank";
        number: string;
        intitule: string;        // Nom du titulaire du compte
    };
    rejectReason?: string;
    currency: "CDF" | "USD";
    correspondent: string
    status?: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'REJECTED' | 'DUPLICATE_IGNORED';
}

export interface Retrait extends BaseRetrait, BackendData {
    displayState?: "completed" | "failed" | "review" | "processing" | "approval";
    vendeur: Vendeur;
    providerTransactionId?: string
    payoutId?: string
    payoutInitiationState?: "starting" | "accepted" | "unknown";
    financialSnapshot?: { baseAmount: number; baseCurrency: string };
    reconciliation?: { attempts?: number; lastCheckedAt?: string; lastCheckResult?: string;
      reviewRequired?: boolean; reviewReason?: string; lastVerifiedAt?: string; gatewayStatus?: string; nextCheckAt?: string };
}

export function withdrawalLabel(r: Retrait): string {
    if (r.displayState) return { completed: "Retrait réussi", failed: "Retrait définitivement échoué ou rejeté",
      review: "Vérification nécessaire", processing: "Transfert en cours", approval: "En attente de validation" }[r.displayState];
    if (r.reconciliation?.reviewRequired) return "Vérification nécessaire";
    if (r.status === "COMPLETED") return "Retrait réussi";
    if (r.status === "REJECTED") return "Retrait échoué ou rejeté";
    if (!r.financialSnapshot || r.payoutInitiationState === "unknown" ||
        r.payoutInitiationState === "starting") return "Vérification nécessaire";
    if (r.status === "ACCEPTED" || r.payoutId || r.payoutInitiationState === "accepted") return "Transfert en cours";
    if (r.status === "PENDING") return "En attente de validation";
    return "À vérifier";
}

export interface RetraitInitiationResponse {
    success: boolean;
    message: string;
    data: {
        retrait: Retrait;
        status: string;
        pawapayData: { failureReason?: { failureCode?: string; failureMessage?: string } } | null;
    }
}
