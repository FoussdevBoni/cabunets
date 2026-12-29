import { useCallback, useEffect, useState } from "react";
import useToken from "../../../hooks/auth/useToken";
import RefundSeriesPanel from "./RefundSeriesPanel";
import { refundApi, refundLabels, refundRecordLabel, type RefundRecord, type RefundPolicy, type RefundSimulation, type RefundOrder, type RefundDebt } from "../../../services/refundApi";

const field = "block w-full rounded border px-3 py-2";
const button = "rounded bg-primary px-3 py-2 text-white disabled:opacity-50";
const confirmations: Record<string, string> = {
  review: "EXAMINER", reject: "REFUSER", approve: "APPROUVER", execute: "REMBOURSER"
};

export default function FinancialRefundsPage() {
  const { token } = useToken();
  const [policies, setPolicies] = useState<RefundPolicy[]>([]);
  const [items, setItems] = useState<RefundRecord[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [hours, setHours] = useState("");
  const [delivered, setDelivered] = useState("");
  const [evidence, setEvidence] = useState("");
  const [reference, setReference] = useState("");
  const [seriesReference, setSeriesReference] = useState("");
  const [retryReference, setRetryReference] = useState("");
  const [seriesAllocation, setSeriesAllocation] = useState("");
  const [series, setSeries] = useState(false);
  const [attested, setAttested] = useState(false);
  const [originalFees, setOriginalFees] = useState("");
  const [refundFees, setRefundFees] = useState("");
  const [sellerShare, setSellerShare] = useState("");
  const [initialShare, setInitialShare] = useState("");
  const [insufficient, setInsufficient] = useState("");
  const [commission, setCommission] = useState("");
  const [search, setSearch] = useState("");
  const [orders, setOrders] = useState<RefundOrder[]>([]);
  const [debts, setDebts] = useState<RefundDebt[] | null>(null);
  const [feeProof, setFeeProof] = useState<Record<string, { amount: string; currency: string; hash: string; reference: string }>>({});
  const [orderId, setOrderId] = useState("");
  const [simulation, setSimulation] = useState<RefundSimulation | null>(null);
  const [checks, setChecks] = useState<Record<string, RefundSimulation>>({});
  const [reason, setReason] = useState("");
  const [proof, setProof] = useState("");
  const [complaint, setComplaint] = useState("");
  const [confirm, setConfirm] = useState<Record<string, string>>({});
  const [actions, setActions] = useState<Record<string, string>>({});
  const load = useCallback(async () => {
    const [p, r] = await Promise.all([refundApi(token, "/policies"), refundApi(token, "")]);
    setPolicies(p); setItems(r.items); setNext(r.next);
  }, [token]);
  useEffect(() => { if (token) load().catch(e => setError(e.message)); }, [token, load]);
  async function run(fn: () => Promise<void>) {
    setBusy(true); setError("");
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Service indisponible."); }
    finally { setBusy(false); }
  }
  const post = (path: string, body: unknown) => refundApi(token, path, body);
  const update = (key: string, value: string) => setConfirm(old => ({ ...old, [key]: value }));
  return <main className="max-w-5xl mx-auto p-4 space-y-6">
    <h1 className="text-2xl font-semibold">Remboursements des commandes</h1>
    <p>Les remboursements exigent une politique active, des frais initiaux confirmés et une capacité fournisseur validée. Les séries nécessitent une attestation distincte.</p>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <h2 className="font-semibold">Politique de remboursement</h2>
      {policies.map(p => <div key={p._id} className="border-t pt-2 space-y-2">
        <p>{p.state} · {p.deadlineHours} h · livrées {p.allowDelivered ? "admises" : "exclues"} · {p.capabilityReference}</p>
        {p.state === "draft" && <div className="flex gap-2">
          <input className={field} placeholder="Saisir ACTIVER" value={confirm[p._id] || ""} onChange={e => update(p._id, e.target.value)} />
          <button className={button} disabled={busy || confirm[p._id] !== "ACTIVER"} onClick={() => run(async () => {
            await post("/policies/" + p._id + "/activate", { confirmation: confirm[p._id] }); await load();
          })}>Activer</button>
        </div>}
        {p.state === "active" && <div className="flex gap-2">
          <input className={field} placeholder="Saisir DÉSACTIVER" value={confirm.disable || ""} onChange={e => update("disable", e.target.value)} />
          <button className={button} disabled={busy || confirm.disable !== "DÉSACTIVER"} onClick={() => run(async () => {
            await post("/policies/disable", { confirmation: confirm.disable }); await load();
          })}>Désactiver</button>
        </div>}
      </div>)}
      <form className="space-y-2 border-t pt-3" onSubmit={e => { e.preventDefault(); void run(async () => {
        await post("/policies", { deadlineHours: Number(hours), allowDelivered: delivered === "yes",
          evidenceRequired: evidence === "yes", commission, insufficientFunds: insufficient,
          originalFees, refundFees, ...(originalFees === "split" ? { originalFeeSellerPercent: Number(initialShare) } : {}),
          ...(refundFees === "contract_fixed" ? {
            refundFeeShares: { seller: Number(sellerShare), platform: 100 - Number(sellerShare) }
          } : {}), capabilityReference: reference,
          ...(seriesReference ? { seriesCapabilityReference: seriesReference, seriesAllocation,
            ...(retryReference ? { seriesRetryReference: retryReference } : {}) } : {}) });
        setAttested(false); await load();
      }); }}>
        <h3 className="font-medium">Créer un brouillon</h3>
        <label className="block">Délai après paiement en heures<input type="number" min="1" max="8760" required className={field} value={hours} onChange={e => setHours(e.target.value)} /></label>
        <label className="block">Commandes livrées<select required className={field} value={delivered} onChange={e => setDelivered(e.target.value)}><option value="">Choisir</option><option value="yes">Admettre</option><option value="no">Exclure</option></select></label>
        <label className="block">Justificatif<select required className={field} value={evidence} onChange={e => setEvidence(e.target.value)}><option value="">Choisir</option><option value="yes">Obligatoire</option><option value="no">Facultatif</option></select></label>
        <label className="block">Commission commerciale<select required className={field} value={commission} onChange={e => setCommission(e.target.value)}>
          <option value="">Choisir</option><option value="reverse_full">Inverser la commission nette</option>
          <option value="retain_net">Conserver la commission nette à la charge du vendeur</option>
        </select></label>
        <label className="block">Frais initiaux<select required className={field} value={originalFees} onChange={e => setOriginalFees(e.target.value)}>
          <option value="">Choisir</option><option value="verified_zero">Frais confirmés à zéro uniquement</option>
          <option value="platform_covers">Cabunets supporte les frais initiaux</option>
          <option value="split">Répartir les frais initiaux entre vendeur et Cabunets</option></select></label>
        {originalFees === "split" && <label className="block">Part vendeur des frais initiaux (%)<input required type="number" min="0" max="100" step="0.01"
          className={field} value={initialShare} onChange={e => setInitialShare(e.target.value)} />Le reste revient à Cabunets.</label>}
        <label className="block">Frais du remboursement<select required className={field} value={refundFees} onChange={e => setRefundFees(e.target.value)}>
          <option value="">Choisir</option><option value="verified_zero">Tarif contractuel nul</option>
          <option value="contract_fixed">Tarif contractuel fixe vérifié</option></select></label>
        {refundFees === "contract_fixed" && <label className="block">Part vendeur (%)<input required type="number" min="0" max="100" step="0.01" className={field}
          value={sellerShare} onChange={e => setSellerShare(e.target.value)} />Le reste revient à Cabunets.</label>}
        <label className="block">Fonds vendeur insuffisants<select required className={field} value={insufficient} onChange={e => setInsufficient(e.target.value)}>
          <option value="">Choisir</option><option value="block">Attendre des fonds suffisants</option>
          <option value="platform_advance">Avance Cabunets avec récupération</option><option value="platform_loss">Perte supportée par Cabunets</option>
        </select></label>
        <label className="block">Référence de validation contractuelle<input required maxLength={300} className={field} value={reference} onChange={e => setReference(e.target.value)} /></label>
        <label className="block">Référence de capacité des séries, si attestée<input maxLength={300} className={field}
          value={seriesReference} onChange={e => { setSeriesReference(e.target.value); setSeriesAllocation(""); setRetryReference(""); }} /></label>
        {seriesReference && <label className="block">Répartition des séries<select required className={field} value={seriesAllocation}
          onChange={e => setSeriesAllocation(e.target.value)}><option value="">Choisir</option>
          <option value="proportional_paid">Proportionnelle au montant payé</option></select></label>}
        {seriesReference && <label className="block">Référence des nouvelles tentatives, si attestée<input maxLength={300}
          className={field} value={retryReference} onChange={e => setRetryReference(e.target.value)} /></label>}
        <label className="flex gap-2"><input type="checkbox" required checked={attested} onChange={e => setAttested(e.target.checked)} /> Capacité et frais vérifiés contractuellement</label>
        <button className={button} disabled={busy || !attested || !delivered || !evidence}>Enregistrer le brouillon</button>
      </form>
    </section>
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <h2 className="font-semibold">Simulation et demande</h2>
      <label className="block">Référence de commande<input className={field} placeholder="Exemple ORD-12AB34CD" value={search} onChange={e => setSearch(e.target.value)} /></label>
      <button className={button} disabled={busy} onClick={() => run(async () => {
        setOrders(await refundApi(token, "/order-search?q=" + encodeURIComponent(search))); setOrderId(""); setSimulation(null);
      })}>Rechercher</button>
      <label className="block">Commande<select className={field} value={orderId} onChange={e => { setOrderId(e.target.value); setSimulation(null); }}>
        <option value="">Choisir une commande</option>{orders.map(o => <option key={o.id} value={o.id}>{o.reference} · {o.amount} {o.currency} · {o.status}</option>)}
      </select></label>
      <button className={button} disabled={busy || !orderId} onClick={() => run(async () => setSimulation(await refundApi(token, "/orders/" + orderId + "/simulate")))}>Simuler</button>
      {simulation && <><p>Montant {simulation.amount} {simulation.currency} · vendeur {simulation.sellerBase} {simulation.baseCurrency} · commission nette {simulation.platformBase} {simulation.baseCurrency} · fonds {simulation.sufficient ? "suffisants" : "insuffisants"}</p>
        <p>Frais initiaux {simulation.allocation?.initialFee ?? "inconnus"} {simulation.currency} · restitution inconnue à ce stade.</p>
        <p>Frais du remboursement estimés {simulation.estimatedRefundFee} {simulation.currency} · frais confirmés inconnus.</p>
        {simulation.feePlan && <p>Frais estimés en {simulation.baseCurrency} · vendeur {simulation.feePlan.sellerBase} · Cabunets {simulation.feePlan.platformBase}</p>}
        <p>Financement {simulation.sufficient ? "possible" : "insuffisant"} · avance éventuelle {simulation.funding?.debt ?? 0} {simulation.baseCurrency}</p>
        <form className="space-y-2" onSubmit={e => { e.preventDefault(); void run(async () => {
          await post("", { orderId, reason, ...(series ? { series: true } : {}), ...(proof ? { evidence: proof } : {}), ...(complaint ? { reclamationId: complaint } : {}) });
          setSimulation(null); await load();
        }); }}>
          <input className={field} required maxLength={500} placeholder="Motif" value={reason} onChange={e => setReason(e.target.value)} />
          <input className={field} maxLength={1000} placeholder="Justificatif" value={proof} onChange={e => setProof(e.target.value)} />
          <input className={field} placeholder="Identifiant de réclamation facultatif" value={complaint} onChange={e => setComplaint(e.target.value)} />
          <label><input type="checkbox" checked={series} onChange={e => setSeries(e.target.checked)} /> Dossier avec remboursements partiels et multiples</label>
          <button className={button} disabled={busy}>Créer le dossier</button>
        </form></>}
    </section>
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <h2 className="font-semibold">Dossiers</h2>
      {items.map(r => {
        const id = String(r._id);
        const choices = r.series ? [] : ["REQUESTED", "REVIEWING"].includes(r.state) ? ["review", "approve", "reject"] :
          r.state === "APPROVED" ? ["execute", "reject"] : [];
        const action = actions[id] || "";
        return <article key={id} className="border-t pt-3 space-y-2">
          <p className="font-medium">{refundRecordLabel(r)} · paiement initial {r.amount} {r.currency}</p>
          {r.progress && <p>Remboursé {r.progress.completed} {r.currency} · engagé {r.progress.committed} {r.currency} · reste {r.progress.remaining} {r.currency}</p>}
          {r.series && <RefundSeriesPanel token={token} record={r} reload={load} />}
          <p>Commande {r.orderId} · {r.reason}</p>
          {r.evidence && <p>Justificatif {r.evidence}</p>}
          {r.reclamationId && <p>Réclamation {r.reclamationId}</p>}
          <p>Vendeur {r.sellerBase} {r.baseCurrency} · plateforme {r.platformBase} {r.baseCurrency} · frais du remboursement confirmés {r.confirmedRefundFee ?? "inconnus"} {r.currency}</p>
          {r.state === "COMPLETED" && r.policySnapshot?.refundFees === "contract_fixed" && r.confirmedRefundFee == null && <details><summary>Examiner une preuve de frais</summary>
            {["amount", "currency", "hash", "reference"].map(k => <label key={k} className="block">{{ amount: "Montant", currency: "Devise", hash: "SHA-256 du document", reference: "Référence du relevé" }[k]}
              <input className={field} value={feeProof[id]?.[k as keyof typeof feeProof[string]] || ""} onChange={e => setFeeProof(old => ({
                ...old, [id]: { ...(old[id] || { amount: "", currency: "", hash: "", reference: "" }), [k]: e.target.value }
              }))} /></label>)}
            <input className={field} placeholder="Saisir CONFIRMER LES FRAIS" value={confirm["fee" + id] || ""} onChange={e => update("fee" + id, e.target.value)} />
            <button className={button} disabled={busy || confirm["fee" + id] !== "CONFIRMER LES FRAIS"} onClick={() => run(async () => {
              const p = feeProof[id]; await post("/" + id + "/fees/confirm", { amount: p?.amount, currency: p?.currency,
                documentHash: p?.hash, sourceReference: p?.reference, confirmation: confirm["fee" + id] }); await load();
            })}>Confirmer sur pièce examinée</button>
          </details>}
          {r.state === "COMPLETED" && !!r.allocation?.initialFee && <details><summary>Restitution des frais initiaux · {r.initialFeeRestitution}</summary>
            {["amount", "currency", "hash", "reference"].map(k => <label key={k} className="block">{{ amount: "Montant restitué", currency: "Devise", hash: "SHA-256 du document", reference: "Référence du relevé" }[k]}
              <input className={field} value={feeProof["initial" + id]?.[k as keyof typeof feeProof[string]] || ""} onChange={e => setFeeProof(old => ({
                ...old, ["initial" + id]: { ...(old["initial" + id] || { amount: "", currency: "", hash: "", reference: "" }), [k]: e.target.value }
              }))} /></label>)}
            <input className={field} placeholder="Saisir CONFIRMER LA RESTITUTION" value={confirm["initial" + id] || ""} onChange={e => update("initial" + id, e.target.value)} />
            <button className={button} disabled={busy || confirm["initial" + id] !== "CONFIRMER LA RESTITUTION"} onClick={() => run(async () => {
              const p = feeProof["initial" + id]; await post("/" + id + "/restitution/confirm", { amount: p?.amount, currency: p?.currency,
                documentHash: p?.hash, sourceReference: p?.reference, confirmation: confirm["initial" + id] }); await load();
            })}>Confirmer sur pièce examinée</button>
          </details>}
          <details>
            <summary className="cursor-pointer">Historique du dossier</summary>
            <ul>{r.history?.map((h, i) => <li key={i}>{refundLabels[h.state] || h.state} · {new Date(h.at).toLocaleString("fr-FR")} · {h.reason}</li>)}</ul>
          </details>
          {["REQUESTED", "REVIEWING", "APPROVED"].includes(r.state) &&
            <button className={button} disabled={busy} onClick={() => run(async () => {
              const check: RefundSimulation = await refundApi(token, "/orders/" + r.orderId + "/simulate");
              setChecks(old => ({ ...old, [id]: check }));
            })}>Vérifier les fonds disponibles</button>}
          {checks[id] && <p>Disponible vendeur {checks[id].sellerAvailable} {checks[id].baseCurrency} · plateforme {checks[id].platformAvailable} {checks[id].baseCurrency} · {checks[id].sufficient ? "suffisant" : "insuffisant"}</p>}
          {r.reviewRequired && <p className="text-red-700">Contradiction à examiner.</p>}
          {!!choices.length && <select className={field} value={action} onChange={e => { setActions(o => ({ ...o, [id]: e.target.value })); update(id, ""); }}>
            <option value="">Choisir une action</option>{choices.map(a => <option key={a} value={a}>{{ review: "Examiner", approve: "Approuver", reject: "Refuser", execute: "Rembourser" }[a]}</option>)}
          </select>}
          {action && choices.includes(action) && <div className="flex gap-2">
            <input className={field} placeholder={"Saisir " + confirmations[action]} value={confirm[id] || ""} onChange={e => update(id, e.target.value)} />
            <button className={button} disabled={busy || confirm[id] !== confirmations[action]} onClick={() => run(async () => {
              if (action === "execute") await post("/" + id + "/execute", { confirmation: confirm[id] });
              else await post("/" + id + "/decision", { action, confirmation: confirm[id] });
              setActions(o => ({ ...o, [id]: "" })); update(id, ""); await load();
            })}>Confirmer</button>
          </div>}
          {!r.series && ["SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW", "COMPLETED", "FAILED"].includes(r.state) &&
            <button className={button} disabled={busy} onClick={() => run(async () => { await post("/" + id + "/check", {}); await load(); })}>Vérifier auprès de Cabupay</button>}
        </article>;
      })}
      {next && <button className={button} disabled={busy} onClick={() => run(async () => {
        const r = await refundApi(token, "?before=" + next); setItems(old => [...old, ...r.items]); setNext(r.next);
      })}>Afficher la suite</button>}
    </section>
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <h2 className="font-semibold">Créances vendeurs</h2>
      <button className={button} disabled={busy} onClick={() => run(async () => setDebts(await refundApi(token, "/debts")))}>Consulter</button>
      {debts?.map(d => <p key={d.refundId}>Dossier {d.refundId} · vendeur {d.sellerId} · initial {d.initial} {d.currency} · récupéré {d.recovered} {d.currency} · reste {d.remaining} {d.currency}</p>)}
    </section>
  </main>;
}
