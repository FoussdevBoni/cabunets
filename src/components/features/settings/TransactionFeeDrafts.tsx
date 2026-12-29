import { getErrorDetails } from "../../../utils/errorDetails";
import { useEffect, useState , useCallback } from "react";
import axios from "axios";
import useToken from "../../../hooks/auth/useToken";
import { API_URL } from "../../../utils/api";

type Kind = "payment" | "withdrawal";
type Shares = { client?: number; seller: number; platform: number };
type Revision = { _id: number; values: Partial<Record<Kind, Shares>>; previous: Partial<Record<Kind, Shares>>;
  changedBy: string; changedAt: string };
const fields = { payment: ["client", "seller", "platform"], withdrawal: ["seller", "platform"] } as const;
const labels: Record<string, string> = { client: "Client", seller: "Vendeur", platform: "Cabunets" };
type Inputs = Record<string, string>;
const empty = (): Inputs => ({ client: "", seller: "", platform: "" });
const toInputs = (v?: Shares): Inputs => v ? Object.fromEntries(Object.entries(v).map(([k, n]) => [k, String(n)])) : empty();

export default function TransactionFeeDrafts() {
  const { token } = useToken();
  const [version, setVersion] = useState(0);
  const [values, setValues] = useState<Record<Kind, Inputs>>({ payment: empty(), withdrawal: empty() });
  const [history, setHistory] = useState<Revision[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState("");
  const headers = { Authorization: `Bearer ${token}` };
  const url = `${API_URL}/settings/transaction-fees`;

  const load = useCallback(async (reset: boolean) => {
    const headers = { Authorization: `Bearer ${token}` };
    try {
      const { data } = await axios.get(url, { headers });
      const latest: Revision | null = data.latest;
      setVersion(latest?._id || 0);
      setHistory(data.history);
      setHasOlder(data.history.length === 50);
      if (reset) setValues({ payment: toInputs(latest?.values.payment), withdrawal: toInputs(latest?.values.withdrawal) });
      setReady(true);
    } catch {
      setReady(false);
      setMessage("Impossible de charger les répartitions.");
    }
  }, [token, url]);
  useEffect(() => { if (token) void load(true); }, [token, load]);

  function total(kind: Kind) {
    return fields[kind].reduce((sum, key) => sum + Number(values[kind][key] || 0), 0);
  }
  function valid(kind: Kind) {
    return fields[kind].every(key => {
      const raw = values[kind][key];
      const n = Number(raw);
      return raw !== "" && Number.isFinite(n) && n >= 0 && n <= 100 &&
        Math.abs(n * 100 - Math.round(n * 100)) < 1e-7;
    }) && Math.round(total(kind) * 100) === 10000;
  }
  async function save(kind: Kind) {
    if (!valid(kind)) return;
    setBusy(true);
    setMessage("");
    try {
      const shares = Object.fromEntries(fields[kind].map(key => [key, Number(values[kind][key])]));
      await axios.put(url, { kind, shares, expectedVersion: version }, { headers });
      await load(false);
      setMessage("Brouillon enregistré. Aucun tarif n’est activé.");
    } catch (error: unknown) {
      const requestErrorDetails = getErrorDetails(error);
      setMessage(requestErrorDetails?.response?.data?.message || "Enregistrement impossible.");
    } finally { setBusy(false); }
  }
  async function older() {
    if (!history.length) return;
    try {
      const { data } = await axios.get(url, { headers, params: { before: history[history.length - 1]._id } });
      setHistory(old => [...old, ...data.history]);
      setHasOlder(data.history.length === 50);
    } catch { setMessage("Impossible de charger l’historique."); }
  }
  return <section className="bg-white rounded-xl border p-6 mb-6 space-y-5">
    <h2 className="text-lg font-bold">Répartition des frais de transaction</h2>
    <p className="text-sm text-gray-600">Brouillons indépendants. Aucun prélèvement n’est activé. Les tarifs du prestataire restent à confirmer.</p>
    {(["payment", "withdrawal"] as Kind[]).map(kind => <div key={kind} className="border rounded-lg p-4 space-y-3">
      <h3 className="font-semibold">{kind === "payment" ? "Frais de paiement" : "Frais de retrait"}</h3>
      <div className="flex flex-wrap gap-4">
        {fields[kind].map(key => <label key={key} className="text-sm">
          {labels[key]} (%)
          <input type="number" min="0" max="100" step="0.01" value={values[kind][key]}
            className="block border rounded px-3 py-2 w-28"
            onChange={e => setValues(old => ({ ...old, [kind]: { ...old[kind], [key]: e.target.value } }))} />
        </label>)}
      </div>
      <p className="text-sm">Total {Number(total(kind).toFixed(2))} %</p>
      {valid(kind) && <p className="text-sm text-gray-600">
        Exemple pour {kind === "payment" ? "10 000 CDF" : "100 USD"} de frais
        {" "}{fields[kind].map(key => `${labels[key]} ${(Number(values[kind][key]) * (kind === "payment" ? 100 : 1)).toFixed(2)}`).join(" · ")}
      </p>}
      <button className="bg-primary text-white rounded px-4 py-2 disabled:opacity-50"
        disabled={!ready || busy || !valid(kind)} onClick={() => void save(kind)}>Enregistrer le brouillon</button>
    </div>)}
    {message && <p role="status" className="text-sm">{message}</p>}
    <button className="text-sm underline" onClick={() => { setMessage(""); void load(true); }}>Actualiser</button>
    {history.length > 0 && <details><summary className="cursor-pointer">Historique des modifications</summary>
      {history.map(r => <p className="text-xs border-b py-2" key={r._id}>
        Version {r._id} · {new Date(r.changedAt).toLocaleString("fr-FR")} · {r.changedBy}<br />
        Avant {JSON.stringify(r.previous)} · Après {JSON.stringify(r.values)}
      </p>)}
      {hasOlder && <button className="text-sm underline" onClick={() => void older()}>Charger les précédentes</button>}
    </details>}
  </section>;
}
