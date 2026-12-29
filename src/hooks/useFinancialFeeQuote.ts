import { useEffect, useState } from "react";
import axios from "axios";
import { API_URL } from "../utils/api";

export type FinancialFeeQuote = {
  id: string; version: string; currency: string; principal: string; estimatedFee: string;
  parts: Record<string, string>; customerTotal?: string; sellerNet?: string; platformNet?: string;
  walletDebit?: string; transfer?: string; mode?: "A" | "B";
};
export function useFinancialFeeQuote(path: string, payload: Record<string, unknown>, enabled: boolean, token?: string) {
  const key = JSON.stringify(payload);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<{ key: string; quote: FinancialFeeQuote | null; maxRetirable?: number; error?: string }>({
    key: "", quote: null
  });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      axios.post(API_URL + path, JSON.parse(key), {
        signal: controller.signal,
        ...(token ? { headers: { Authorization: "Bearer " + token } } : {})
      }).then(({ data }) => {
        if (!controller.signal.aborted) setState({ key, quote: data.quote || null, maxRetirable: data.maxRetirable });
      }).catch(error => {
        if (!controller.signal.aborted) setState({ key, quote: null, error:
          axios.isAxiosError(error) ? error.response?.data?.message || "Devis indisponible." : "Devis indisponible." });
      });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [key, path, enabled, token, refresh]);
  const fresh = enabled && state.key === key;
  return { quote: fresh ? state.quote : null, maxRetirable: fresh ? state.maxRetirable : undefined,
    error: fresh ? state.error : undefined, loading: enabled && !fresh,
    refresh: () => { setState({ key: "", quote: null }); setRefresh(n => n + 1); } };
}
