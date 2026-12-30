import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { API_URL } from "../../utils/api";
import useToken from "../auth/useToken";
import type { ICabunetWallet, IPawaPayBalance, IWalletInfo } from "./useWallet";

type Page = { data: IWalletInfo[]; pagination: { hasMore: boolean; total: number } };

// Each section loads independently. Seller pages appear as soon as they arrive.
export default function useAdminWalletOverview() {
  const { token } = useToken();
  const [revision, setRevision] = useState(0);
  const [wallets, setWallets] = useState<IWalletInfo[]>([]);
  const [totalSellers, setTotalSellers] = useState<number | null>(null);
  const [walletsLoading, setWalletsLoading] = useState(true);
  const [walletsError, setWalletsError] = useState(false);
  const [cabunetWallet, setCabunetWallet] = useState<ICabunetWallet | null>(null);
  const [cabunetLoading, setCabunetLoading] = useState(true);
  const [pawaPayBalances, setPawaPayBalances] = useState<IPawaPayBalance[]>([]);
  const [pawaPayLoading, setPawaPayLoading] = useState(true);
  const [pawaPayError, setPawaPayError] = useState(false);
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    const config = {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
      timeout: 45000,
    };
    setWallets([]);
    setTotalSellers(null);
    setWalletsLoading(true);
    setWalletsError(false);
    setCabunetWallet(null);
    setCabunetLoading(true);
    setPawaPayBalances([]);
    setPawaPayLoading(true);
    setPawaPayError(false);

    void (async () => {
      try {
        let page = 1;
        let hasMore = true;
        while (hasMore && !controller.signal.aborted) {
          const { data } = await axios.get<Page>(`${API_URL}/wallet/page`, {
            ...config, params: { page, limit: 20 },
          });
          if (controller.signal.aborted) return;
          setWallets(previous => {
            const byId = new Map(previous.map(w => [w.vendeurId, w]));
            for (const wallet of data.data) byId.set(wallet.vendeurId, wallet);
            return [...byId.values()];
          });
          setTotalSellers(data.pagination.total);
          hasMore = data.pagination.hasMore;
          page++;
        }
      } catch {
        if (!controller.signal.aborted) setWalletsError(true);
      } finally {
        if (!controller.signal.aborted) setWalletsLoading(false);
      }
    })();

    void axios.get<{ data: ICabunetWallet }>(`${API_URL}/wallet/cabunet`, config)
      .then(({ data }) => { if (!controller.signal.aborted) setCabunetWallet(data.data); })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setCabunetLoading(false); });

    void axios.get<{ data: IPawaPayBalance[] | { data?: IPawaPayBalance[]; balances?: IPawaPayBalance[] } }>(
      `${API_URL}/wallet/pawapay/balances`, { ...config, timeout: 15000 },
    ).then(({ data }) => {
      if (controller.signal.aborted) return;
      const payload = data.data;
      const balances = Array.isArray(payload) ? payload : payload?.data ?? payload?.balances;
      if (!Array.isArray(balances)) throw new Error("Format de solde invalide.");
      setPawaPayBalances(balances);
    }).catch(() => { if (!controller.signal.aborted) setPawaPayError(true); })
      .finally(() => { if (!controller.signal.aborted) setPawaPayLoading(false); });
    return () => controller.abort();
  }, [token, revision]);

  return { wallets, totalSellers, walletsLoading, walletsError, cabunetWallet, cabunetLoading,
    pawaPayBalances, pawaPayLoading, pawaPayError, refresh };
}
