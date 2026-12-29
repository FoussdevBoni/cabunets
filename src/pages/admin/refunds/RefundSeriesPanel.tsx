import { useState } from "react";
import { refundApi, refundLabels, type RefundRecord } from "../../../services/refundApi";

type Operation = { _id: string; amount: string; currency: string; state: string; verifiedFinal?: boolean;
  allocation?: { sellerReserve: number; platformReserve: number; debt: number; sellerBase: number;
    platformBase: number; refundFee: { amount: string }; paidAfter: string } };
const field = "block w-full rounded border px-3 py-2";
const button = "rounded bg-primary px-3 py-2 text-white disabled:opacity-50";

function SeriesProof({ token, operationId, restitution, reload }: {
  token: string; operationId: string; restitution: boolean; reload: () => Promise<void>
}) {
  const [amount, setAmount] = useState(""), [currency, setCurrency] = useState("");
  const [hash, setHash] = useState(""), [reference, setReference] = useState("");
  const [confirmation, setConfirmation] = useState(""), [message, setMessage] = useState("");
  const phrase = restitution ? "CONFIRMER LA RESTITUTION" : "CONFIRMER LES FRAIS";
  return <details><summary>{restitution ? "Restitution des frais initiaux" : "Frais du remboursement"}</summary>
    <form className="space-y-2" onSubmit={async e => {
      e.preventDefault();
      try {
        await refundApi(token, "/operations/" + operationId + (restitution ? "/restitution/confirm" : "/fees/confirm"),
          { amount, currency, documentHash: hash, sourceReference: reference, confirmation });
        setMessage("Preuve enregistrée. Consultez les éventuelles anomalies."); setConfirmation(""); await reload();
      } catch (err) { setMessage(err instanceof Error ? err.message : "Service indisponible."); }
    }}>
      <input required className={field} placeholder="Montant" value={amount} onChange={e => setAmount(e.target.value)} />
      <input required className={field} placeholder="Devise" value={currency} onChange={e => setCurrency(e.target.value)} />
      <input required className={field} placeholder="SHA-256 du document" value={hash} onChange={e => setHash(e.target.value)} />
      <input required className={field} placeholder="Référence du relevé" value={reference} onChange={e => setReference(e.target.value)} />
      <input required className={field} placeholder={"Saisir " + phrase} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
      <button className={button} disabled={confirmation !== phrase}>Confirmer sur pièce examinée</button>
      {message && <p role="status">{message}</p>}
    </form></details>;
}

export default function RefundSeriesPanel({ token, record, reload }: { token: string; record: RefundRecord; reload: () => Promise<void> }) {
  const [ops, setOps] = useState<Operation[] | null>(null);
  const [amount, setAmount] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [cancelConfirmation, setCancelConfirmation] = useState("");
  const [retry, setRetry] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [simulation, setSimulation] = useState<null | { baseCurrency: string; currency: string; completed: string; remaining: string;
    sellerAvailable: number; platformAvailable: number; allocation: { sellerReserve: number; platformReserve: number; debt: number; refundFee: { amount: string } } }>(null);
  const path = "/" + record._id;
  async function load() { setOps(await refundApi(token, path + "/operations")); }
  async function run(fn: () => Promise<void>) {
    setBusy(true); setError("");
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Service indisponible."); }
    finally { setBusy(false); }
  }
  const last = ops?.[ops.length - 1];
  return <section className="space-y-2">
    <p>Montant payé {record.amount} {record.currency} · remboursé {record.completedAmount || "0"} {record.currency}</p>
    <button className={button} disabled={busy} onClick={() => run(load)}>Consulter les opérations</button>
    {error && <p role="alert">{error}</p>}
    {ops?.map(o => <div key={o._id} className="border-t p-2">
      <p>{refundLabels[o.state] || o.state} · {o.amount} {o.currency}</p>
      {o.allocation && <p>Réserves · vendeur {o.allocation.sellerReserve} {record.baseCurrency} · Cabunets {o.allocation.platformReserve} {record.baseCurrency} · avance {o.allocation.debt} {record.baseCurrency}</p>}
      {o.state === "APPROVED" && <button className={button} disabled={busy || confirmation !== "REMBOURSER"}
        onClick={() => run(async () => { await refundApi(token, path + "/operations/execute", { confirmation }); setConfirmation(""); await load(); await reload(); })}>Exécuter</button>}
      {o.state === "COMPLETED" && <><SeriesProof token={token} operationId={o._id} restitution={false} reload={load} />
        <SeriesProof token={token} operationId={o._id} restitution reload={load} /></>}
      {["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW", "COMPLETED", "FAILED"].includes(o.state) &&
        <button className={button} disabled={busy} onClick={() => run(async () => {
          await refundApi(token, "/operations/" + o._id + "/check", {}); await load(); await reload();
        })}>Vérifier</button>}
    </div>)}
    {last?.state === "APPROVED" && <input className={field} placeholder="Saisir REMBOURSER" value={confirmation} onChange={e => setConfirmation(e.target.value)} />}
    {last?.state === "APPROVED" && <input className={field} placeholder="Saisir ANNULER" value={cancelConfirmation}
      onChange={e => setCancelConfirmation(e.target.value)} />}
    {last?.state === "APPROVED" && <button className={button} disabled={busy || cancelConfirmation !== "ANNULER"}
      onClick={() => run(async () => { await refundApi(token, path + "/operations/cancel", { confirmation: cancelConfirmation }); setCancelConfirmation(""); await load(); await reload(); })}>Annuler la réservation</button>}
    {ops && ["REQUESTED", "REVIEWING", "COMPLETED", "FAILED"].includes(record.state) && !record.reviewRequired &&
      <form className="space-y-2" onSubmit={e => { e.preventDefault(); void run(async () => {
        await refundApi(token, path + "/operations/approve", { amount, confirmation,
          ...(retry && last ? { previousReference: last._id } : {}) });
        setAmount(""); setConfirmation(""); setRetry(false); await load(); await reload();
      }); }}>
        <label className="block">Montant à rembourser en {record.currency}<input required className={field} value={amount} onChange={e => { setAmount(e.target.value); setSimulation(null); }} /></label>
        {last?.state === "FAILED" && last.verifiedFinal && <label><input type="checkbox" checked={retry} onChange={e => {
          setRetry(e.target.checked); setAmount(e.target.checked ? last.amount : "");
        }} /> Nouvelle tentative de l’opération échouée</label>}
        <input className={field} placeholder="Saisir APPROUVER" value={confirmation} onChange={e => setConfirmation(e.target.value)} />
        <button type="button" className={button} disabled={busy || !amount} onClick={() => run(async () => {
          setSimulation(await refundApi(token, path + "/operations/simulate", { amount,
            ...(retry && last ? { previousReference: last._id } : {}) }));
        })}>Simuler</button>
        {simulation && <div><p>Déjà remboursé {simulation.completed} {simulation.currency} · reste {simulation.remaining} {simulation.currency}</p>
          <p>Disponibles {simulation.sellerAvailable} vendeur et {simulation.platformAvailable} Cabunets en {simulation.baseCurrency}</p>
          <p>À réserver {simulation.allocation.sellerReserve} vendeur et {simulation.allocation.platformReserve} Cabunets en {simulation.baseCurrency} · avance {simulation.allocation.debt} {simulation.baseCurrency}</p>
          <p>Frais du remboursement {simulation.allocation.refundFee.amount} {simulation.currency}</p></div>}
        <button className={button} disabled={busy || confirmation !== "APPROUVER"}>Réserver et approuver</button>
      </form>}
  </section>;
}
