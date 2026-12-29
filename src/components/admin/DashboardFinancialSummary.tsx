import { useEffect, useState } from "react";
import axios from "axios";
import { BarChart3, CalendarDays, RefreshCw, Wallet } from "lucide-react";
import { API_URL } from "../../utils/api";
import useToken from "../../hooks/auth/useToken";

type CurrencyRow = {
  currency: string;
  orders: number;
  sales: string | null;
  salesCount: number;
  commission: string | null;
  commissionCount: number;
  estimatedFees: string | null;
  feeCount: number;
  estimatedPlatformFees: string | null;
  platformFeeCount: number;
};

type Summary = {
  currencies: CurrencyRow[];
  periods?: {
    month: string;
    currency: string;
    orders: number;
    sales: string | null;
    todayOrders: number;
    todaySales: string | null;
    yesterdayOrders: number;
    yesterdaySales: string | null;
  }[];
  wallet: null | {
    currency: string;
    available: number;
    reservedWithdrawals: number;
    reservedRefunds: number;
  };
};

function money(value: string | number | null, currency: string) {
  if (value === null || !Number.isFinite(Number(value))) return "Non disponible";
  return `${Number(value).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} ${currency}`;
}

function orderLabel(count: number) {
  return `${count.toLocaleString("fr-FR")} ${count === 1 ? "commande" : "commandes"}`;
}

function monthLabel(month: string) {
  const [year, number] = month.split("-").map(Number);
  return new Intl.DateTimeFormat("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(Date.UTC(year, number - 1, 1)));
}

function Metric({ label, value, currency, count, total }: {
  label: string;
  value: string | null;
  currency: string;
  count: number;
  total: number;
}) {
  const available = value !== null && Number.isFinite(Number(value));
  return <div className="rounded-xl bg-gray-50 px-4 py-3">
    <dt className="text-sm font-medium text-gray-600">{label}</dt>
    <dd className={`mt-1 text-base font-semibold ${available ? "text-gray-900" : "text-gray-500"}`}>
      {money(value, currency)}
      {!available ? <span className="mt-1 block text-xs font-normal leading-relaxed text-gray-500">
        Aucun montant disponible pour ces commandes.
      </span> : count < total ? <span className="mt-1 block text-xs font-normal leading-relaxed text-gray-500">
        Données disponibles pour {orderLabel(count)} sur {total.toLocaleString("fr-FR")}.
      </span> : null}
    </dd>
  </div>;
}

export default function DashboardFinancialSummary() {
  const { token } = useToken();
  const [data, setData] = useState<Summary | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setData(null);
    setFailed(false);
    axios.get<Summary>(`${API_URL}/stats/admin-financial`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    }).then(r => setData(r.data)).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [token, attempt]);

  const periods = data?.periods;
  return <section aria-labelledby="financial-overview-title" className="mb-8 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm sm:p-6">
    <div className="mb-5 flex items-start gap-3">
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-orange-100 text-orange-700">
        <BarChart3 className="h-5 w-5" aria-hidden="true" />
      </div>
      <div>
        <h2 id="financial-overview-title" className="text-xl font-bold text-gray-900">Ventes et finances</h2>
        <p className="mt-1 text-sm leading-relaxed text-gray-600">
          Retrouvez les ventes livrées ou terminées, avant déduction des remboursements.
        </p>
      </div>
    </div>
    {!data ? <div role="status" className="rounded-xl bg-gray-50 p-4 text-sm text-gray-600">
      {failed ? <>
        <p>Les chiffres financiers sont momentanément indisponibles.</p>
        <button type="button" onClick={() => setAttempt(n => n + 1)}
          className="mt-3 inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 font-medium text-gray-800 hover:bg-gray-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
          <RefreshCw className="h-4 w-4" aria-hidden="true" /> Réessayer
        </button>
      </> : <p>Chargement des chiffres financiers…</p>}
    </div> : <>
      {periods && <div className="mb-6 rounded-2xl border border-orange-200 bg-orange-50 p-4 sm:p-5">
        <h3 className="flex items-center gap-2 text-lg font-bold text-gray-900">
          <CalendarDays className="h-5 w-5 text-orange-700" aria-hidden="true" /> Ventes aujourd’hui
        </h3>
        <p className="mt-1 text-sm text-gray-600">Commandes livrées ou terminées aujourd’hui, heure du Bénin.</p>
        {periods.some(p => p.todayOrders > 0) ? <>
          <p className="mt-3 text-sm font-medium text-gray-700">
            {orderLabel(periods.reduce((sum, p) => sum + p.todayOrders, 0))} au total
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {periods.filter(p => p.todayOrders > 0).map(p => <div key={p.currency} className="rounded-xl bg-white px-4 py-3">
              <p className="text-sm text-gray-600">{p.currency} · {orderLabel(p.todayOrders)}</p>
              <p className="mt-1 break-words text-xl font-bold text-gray-900">{money(p.todaySales, p.currency)}</p>
            </div>)}
          </div>
        </> : <p className="mt-3 text-sm text-gray-700">Aucune vente enregistrée aujourd’hui.</p>}
        {periods.some(p => p.yesterdayOrders > 0) && <div className="mt-4 border-t border-orange-200 pt-3">
          <p className="text-sm font-medium text-gray-700">Pour comparer avec hier</p>
          {periods.filter(p => p.yesterdayOrders > 0).map(p => <p key={p.currency} className="mt-1 text-sm text-gray-600">
            {p.currency} · {orderLabel(p.yesterdayOrders)} · {money(p.yesterdaySales, p.currency)}
          </p>)}
        </div>}
      </div>}
      <h3 className="mb-3 text-lg font-semibold text-gray-900">Toutes les ventes</h3>
      <p className="mb-3 text-sm text-gray-600">
        {orderLabel(data.currencies.reduce((sum, row) => sum + row.orders, 0))} au total, toutes devises confondues.
      </p>
      {data.currencies.length === 0 && <p className="rounded-xl bg-gray-50 p-4 text-sm text-gray-600">Aucune vente à afficher pour le moment.</p>}
      <div className="grid gap-4 xl:grid-cols-2">
        {data.currencies.map(row => <article key={row.currency} className="overflow-hidden rounded-2xl border border-gray-200">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-orange-50 px-4 py-3">
            <h3 className="font-semibold text-gray-900">Ventes en {row.currency}</h3>
            <span className="rounded-full bg-white px-3 py-1 text-xs font-medium text-gray-700">{orderLabel(row.orders)}</span>
          </div>
          <div className="px-4 py-4">
            <p className="text-sm text-gray-600">Montant total des ventes</p>
            <p className="mt-1 break-words text-2xl font-bold tracking-tight text-gray-900">{money(row.sales, row.currency)}</p>
          </div>
          <dl className="grid gap-2 px-4 pb-4 sm:grid-cols-3">
            <Metric label="Commission sur les ventes" value={row.commission} currency={row.currency} count={row.commissionCount} total={row.orders} />
            <Metric label="Frais estimés" value={row.estimatedFees} currency={row.currency} count={row.feeCount} total={row.orders} />
            <Metric label="Part de Cabunets sur les frais" value={row.estimatedPlatformFees} currency={row.currency} count={row.platformFeeCount} total={row.orders} />
          </dl>
        </article>)}
      </div>
      {periods && periods.length > 0 && <details className="mt-5 rounded-2xl border border-gray-200 p-4">
        <summary className="cursor-pointer rounded-lg font-semibold text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
          Historique des ventes par mois
        </summary>
        <p className="mt-2 text-sm text-gray-600">Les six derniers mois, par devise et avant remboursements.</p>
        <div className="mt-3 space-y-3">
          {Array.from(new Set(periods.map(p => p.month))).map(month => <div key={month} className="rounded-xl bg-gray-50 p-3">
            <h4 className="font-semibold capitalize text-gray-900">{monthLabel(month)}</h4>
            {periods.filter(p => p.month === month).map(p => {
              const maximum = Math.max(0, ...periods.filter(other => other.currency === p.currency)
                .map(other => Number(other.sales) || 0));
              const percent = maximum > 0 ? Math.min(100, Math.max(0, (Number(p.sales) || 0) / maximum * 100)) : 0;
              return <div key={p.currency} className="mt-3">
                <div className="flex flex-wrap justify-between gap-2 text-sm">
                  <span className="text-gray-600">{orderLabel(p.orders)} · {p.currency}</span>
                  <span className="font-semibold text-gray-900">{money(p.sales, p.currency)}</span>
                </div>
                <div aria-hidden="true" className="mt-2 h-2 overflow-hidden rounded-full bg-gray-200">
                  <div className="h-full rounded-full bg-orange-500" style={{ width: `${percent}%` }} />
                </div>
              </div>;
            })}
          </div>)}
        </div>
      </details>}
      <div className="mt-5 rounded-2xl border border-gray-200 p-4">
        <h3 className="flex items-center gap-2 font-semibold text-gray-900">
          <Wallet className="h-5 w-5 text-orange-700" aria-hidden="true" /> Solde de Cabunets
        </h3>
        {data.wallet ? <dl className="mt-3 grid gap-3 sm:grid-cols-3">
          {[
            ["Disponible", data.wallet.available],
            ["Réservé pour les retraits", data.wallet.reservedWithdrawals],
            ["Réservé pour les remboursements", data.wallet.reservedRefunds],
          ].map(([label, value]) => <div key={label} className="rounded-xl bg-gray-50 px-4 py-3">
            <dt className="text-sm text-gray-600">{label}</dt>
            <dd className="mt-1 font-semibold text-gray-900">{money(value, data.wallet!.currency)}</dd>
          </div>)}
        </dl> : <p className="mt-2 text-sm leading-relaxed text-gray-600">
          Le solde et les montants réservés sont momentanément indisponibles. Une vérification du compte peut être nécessaire.
        </p>}
      </div>
    </>}
  </section>;
}
