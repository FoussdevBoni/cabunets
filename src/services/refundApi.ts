import { API_URL } from "../utils/api";

export type RefundRecord = {
  _id: string; orderId: string; state: string; amount: string; currency: string;
  series?: boolean; completedAmount?: string; activeOperationId?: string;
  progress?: { paid: string; completed: string; committed: string; remaining: string; status: "none" | "partial" | "full" };
  sellerBase?: number; platformBase?: number; baseCurrency?: string; reason?: string;
  confirmedRefundFee?: string | null; reviewRequired?: boolean;
  policySnapshot?: { refundFees: string };
  allocation?: { initialFee: number }; initialFeeRestitution?: string;
  evidence?: string; reclamationId?: string; history?: { state: string; at: string; reason: string }[];
};
export type RefundPolicy = { _id: string; state: string; deadlineHours: number; allowDelivered: boolean; capabilityReference: string; seriesCapabilityReference?: string };
export type RefundOrder = { id: string; reference: string; amount: number; currency: string; status: string };
export type RefundDebt = { refundId: string; sellerId: string; currency: string; initial: number; recovered: number; remaining: number };
export type RefundSimulation = { amount: number; currency: string; sellerBase: number; platformBase: number;
  baseCurrency: string; sufficient: boolean; estimatedRefundFee: string; sellerAvailable: number; platformAvailable: number;
  allocation?: { initialFee: number; restitution: string }; feePlan?: { sellerBase: number; platformBase: number };
  funding?: { deficit: number; debt: number } | null };

export const refundLabels: Record<string, string> = {
  REQUESTED: "Demande enregistrée", REVIEWING: "En examen", REJECTED: "Refusée",
  APPROVED: "Approuvée, fonds réservés", SUBMITTING: "Transmission en cours",
  PROCESSING: "Traitement en cours", UNKNOWN: "Résultat à vérifier",
  COMPLETED: "Remboursement confirmé", FAILED: "Échec définitif", REVIEW: "Vérification nécessaire"
};
export function refundRecordLabel(record: RefundRecord) {
  if (record.progress?.status === "partial" && record.state === "COMPLETED") return "Remboursement partiel confirmé";
  if (record.progress?.status === "full") return "Remboursement intégral confirmé";
  return refundLabels[record.state] || record.state;
}
export async function refundApi(token: string, path: string, body?: unknown) {
  const response = await fetch(API_URL + "/refunds" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || "Service de remboursement indisponible.");
  return result;
}
