import { useEffect, useState } from "react";
import axios from "axios";
import { API_URL } from "../../utils/api";
import useToken from "../../hooks/auth/useToken";

type CurrencyRow = { currency: string; orders: number; sales: string | null; salesCount: number;
  commission: string | null; commissionCount: number; estimatedFees: string | null; feeCount: number;
  estimatedPlatformFees: string | null; platformFeeCount: number };
type Summary = { observedAt: string; currencies: CurrencyRow[]; wallet: null | { currency: string;
  available: number; reservedWithdrawals: number; reservedRefunds: number } };

const amount = (value: string | number | null, currency: string) => value === null
  ? "Inconnu" : `${Number(value).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} ${currency}`;

export default function DashboardFinancialSummary() {
  const { token } = useToken();
  const [data, setData] = useState<Summary | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setData(null); setFailed(false);
    axios.get<Summary>(`${API_URL}/stats/admin-financial`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
    }).then(r => setData(r.data)).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [token]);
  return <section className="bg-white rounded-2xl border p-6 mb-8">
    <h2 className="text-lg font-bold text-gray-900 mb-3">Suivi financier</h2>
    {!data ? <p className="text-sm text-gray-600">{failed ? "Indicateurs indisponibles." : "Chargement des indicateurs…"}</p> : <>
      <p className="text-sm text-gray-600 mb-4">Commandes terminées ou livrées, avant remboursements. Les frais sont estimés selon les instantanés disponibles.</p>
      {data.currencies.length === 0 && <p>Aucune vente enregistrée.</p>}
      {data.currencies.map(row => <div key={row.currency} className="border-t py-3">
        <h3 className="font-semibold">{row.currency} · {row.orders} commandes</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-sm text-gray-700">
          <span>Volume vendu {amount(row.sales, row.currency)}</span>
          <span>Commission commerciale {amount(row.commission, row.currency)} ({row.commissionCount}/{row.orders})</span>
          <span>Frais estimés {amount(row.estimatedFees, row.currency)} ({row.feeCount}/{row.orders})</span>
          <span>Part plateforme des frais estimés {amount(row.estimatedPlatformFees, row.currency)} ({row.platformFeeCount}/{row.orders})</span>
        </div>
      </div>)}
      <div className="border-t pt-3 text-sm text-gray-700">
        {data.wallet ? <><p>Solde plateforme disponible {amount(data.wallet.available, data.wallet.currency)}</p>
          <p>Retraits réservés {amount(data.wallet.reservedWithdrawals, data.wallet.currency)}</p>
          <p>Remboursements réservés {amount(data.wallet.reservedRefunds, data.wallet.currency)}</p></>
          : <p>Solde et réservations indisponibles, rapprochement ou configuration à vérifier.</p>}
      </div>
    </>}
  </section>;
}
