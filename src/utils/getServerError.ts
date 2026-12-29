import { getErrorDetails } from "./errorDetails";

export const getServerError = (error: unknown): string => {
    const details = getErrorDetails(error);
    if (details.response?.data) return details.response.data.message || details.response.data.error || "Une erreur est survenue";
    if (error && typeof error === "object" && "data" in error) {
        const data = getErrorDetails({ response: { data: error.data } }).response?.data;
        return data?.message || data?.error || "Une erreur est survenue";
    }
    return details.message || (typeof error === "string" ? error : "Une erreur inconnue est survenue");
};
