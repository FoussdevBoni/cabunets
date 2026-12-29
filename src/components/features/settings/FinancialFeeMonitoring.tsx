import { useState } from "react";
import axios from "axios";
import useToken from "../../../hooks/auth/useToken";
import { API_URL } from "../../../utils/api";

type Row = { id: string; currency: string; version: string | null; estimated: string | null;
  evidence: string; actual: string | null; difference: string | null; review: boolean };
export default function FinancialFeeMonitoring() {
  const { token } = useToken();
  const [kind, setKind] = useState("deposit");
  const [rows, setRows] = useState<Row[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function load(more = false) {
    setBusy(true); setMessage("");
    try {
      const { data } = await axios.get(API_URL + "/settings/fee-monitoring", {
        headers: { Authorization: "Bearer " + token }, params: { kind, ...(more && next ? { before: next } : {}) }
      });
      setRows(old => more ? [...old, ...data.items] : data.items); setNext(data.next);
    } catch { setMessage("Suivi des frais indisponible."); }
    finally { setBusy(false); }
  }
  return <section className="bg-white border rounded-xl p-6 mb-6 space-y-3">
    <h2 className="text-lg font-bold">Suivi des frais constatés</h2>
    <p className="text-sm text-gray-600">Les écarts restent soumis à examen. Aucune régularisation automatique.</p>
    <select className="border rounded p-2" value={kind} disabled={busy} onChange={e => { setKind(e.target.value); setRows([]); setNext(null); }}>
      <option value="deposit">Paiements</option><option value="payout">Retraits</option>
    </select>
    <button disabled={busy} className="border rounded px-3 py-2 ml-2" onClick={() => void load()}>Consulter</button>
    {message && <p role="alert">{message}</p>}
    {rows.length > 0 && <div className="overflow-auto"><table className="text-sm w-full">
      <thead><tr>{["Opération", "Devise", "Estimation", "Preuve", "Frais confirmés", "Écart"].map(c => <th className="text-left p-2" key={c}>{c}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r.id} className="border-t">
        <td className="p-2">{r.id}</td><td>{r.currency}</td><td>{r.estimated ?? "Inconnue"}</td>
        <td>{({ unknown: "Inconnue", estimated: "Estimée", confirmed: "Confirmée", conflict: "Contradictoire" } as Record<string, string>)[r.evidence] || r.evidence}</td>
        <td>{r.actual ?? "Inconnus"}</td><td className={r.review ? "text-red-700" : ""}>{r.difference ?? "—"} {r.review && "À examiner"}</td>
      </tr>)}</tbody>
    </table></div>}
    {next && <button disabled={busy} className="underline" onClick={() => void load(true)}>Charger la suite</button>}
  </section>;
}
