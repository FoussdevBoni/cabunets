import { useEffect, useState } from "react";
import useToken from "../../../hooks/auth/useToken";
import { refundApi, refundRecordLabel, type RefundRecord } from "../../../services/refundApi";

export default function RefundOrderPanel({ orderId, canRequest = false }: { orderId: string; canRequest?: boolean }) {
  const { token } = useToken();
  const [record, setRecord] = useState<RefundRecord | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [available, setAvailable] = useState(false);
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setLoaded(false); setAvailable(false); setRecord(null);
    if (token && orderId) Promise.all([refundApi(token, "/orders/" + orderId),
      canRequest ? refundApi(token, "/orders/" + orderId + "/availability") : Promise.resolve({ available: false })])
      .then(([r, a]) => { if (active) { setRecord(r); setAvailable(a.available); setLoaded(true); } })
      .catch(() => { if (active) setLoaded(false); });
    return () => { active = false; };
  }, [token, orderId, canRequest]);
  async function submit(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      await refundApi(token, "", { orderId, reason, ...(evidence.trim() ? { evidence } : {}) });
      setRecord(await refundApi(token, "/orders/" + orderId));
    } catch (e) { setError(e instanceof Error ? e.message : "Demande indisponible."); }
    finally { setBusy(false); }
  }
  if (!loaded && !error) return null;
  return <section className="rounded-xl border p-3 space-y-2 text-sm">
    <h3 className="font-semibold">Remboursement</h3>
    {record ? <><p>{refundRecordLabel(record)}</p>
      {record.progress ? <><p>Montant payé {record.progress.paid} {record.currency}</p>
        <p>Remboursé {record.progress.completed} {record.currency} · engagé {record.progress.committed} {record.currency}</p>
        <p>Reste remboursable {record.progress.remaining} {record.currency}</p></> : <p>{record.amount} {record.currency}</p>}
      {record.sellerBase !== undefined && <p>Part vendeur concernée {record.sellerBase} {record.baseCurrency}</p>}</> :
      canRequest && available && <form onSubmit={submit} className="space-y-2">
        <label className="block">Motif<textarea required maxLength={500} value={reason} onChange={e => setReason(e.target.value)} className="block w-full border rounded p-2" /></label>
        <label className="block">Justificatif ou référence<textarea maxLength={1000} value={evidence} onChange={e => setEvidence(e.target.value)} className="block w-full border rounded p-2" /></label>
        <button disabled={busy || !reason.trim()} className="rounded bg-primary text-white px-3 py-2">Demander un remboursement</button>
      </form>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
  </section>;
}
