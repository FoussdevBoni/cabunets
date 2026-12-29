import { useEffect, useState } from "react";
import useToken from "../../../hooks/auth/useToken";
import { API_URL } from "../../../utils/api";

type Owner = { owner: string; label: string };
type Row = { id: string; sourceKind: string; sourceId: string; currency: string | null; date: string | null;
  classification: string; reasons: string[]; state: string; amount?: number | string | null; commission?: number | null;
  sellerNet?: number | null; baseCurrency?: string | null; baseAmount?: number | null; conversionRate?: number | null; conversionDate?: string | null };
type Balance = { currency: string; modeledSigned: number | null; modeledWallet: number | null; available: number | null;
  historicalAdjustment: number; historicalBlocked: boolean; reserved: number; incomplete: boolean };
type Report = { hash: string; owner: string; baseCurrency: string; balance: Balance | null; rows: Row[]; total: number;
  issues: { id: string; category: string; severity: string; entity: string; action: string }[];
  decisions: { id: string; kind: string; delta: number; currency: string; classification: string }[];
  issuesTruncated: boolean; decisionsTruncated: boolean; classificationSummary: Record<string, number>;
  totalsByCurrency: { currency: string; recordedPaid: number; completedWithdrawals: number; reservedWithdrawals: number }[];
  refunds: { id: string; amount: string; currency: string; state: string }[];
  adjustments: { refundId: string; currency: string; debtInitial: number; recovered: number; sellerCredit: number; sellerDebit: number }[] };
type Evidence = { id: string; sha256: string; reference: string; nature?: string };
type Preview = { proposalHash: string; currency: string; impact: number | null; proposedSignedBalance: number | null;
  details: { platformImpact?: number | null }; evidenceHash: string | null };
const field = "block w-full rounded border px-3 py-2";
const button = "rounded bg-primary px-3 py-2 text-white disabled:opacity-50";
const labels: Record<string, string> = { verified: "Vérifié", calculable: "Calculable", estimated: "Estimé",
  unknown: "Indéterminable", conflict: "Contradictoire", order: "Commande", withdrawal: "Retrait", decision: "Décision",
  refund: "Remboursement", adjustment: "Ajustement", fee: "Frais", COMPLETED: "Terminé", DELIVERED: "Livré",
  PENDING: "En attente", ACCEPTED: "Accepté", REJECTED: "Rejeté", uncertain: "Résultat incertain", opening: "Ouverture",
  commission_missing: "Commission historique absente", exchange_snapshot_missing: "Taux historique absent",
  financial_date_missing: "Date financière inconnue", payment_evidence_missing: "Preuve du paiement manquante",
  fees_unknown: "Frais inconnus", snapshot_conflict: "Valeurs contradictoires", duplicate_deposit: "Paiement référencé plusieurs fois",
  paid_not_eligible: "Paiement sans vente éligible", already_opened: "Ouverture existante", negative_amount: "Montant négatif",
  withdrawal_snapshot_missing: "Valeurs du retrait absentes", withdrawal_evidence_missing: "Preuve du retrait manquante",
  withdrawal_uncertain_reserved: "Retrait incertain et réservé", refund_conflict: "Remboursement contradictoire",
  refund_uncertain: "Remboursement incertain", refund_fee_unknown: "Frais de remboursement inconnus",
  adjustment_conflict: "Ajustement contradictoire" };
const display = (value: string) => labels[value] || value;
const money = (n: number | null | undefined, currency: string) => n == null ? "Inconnu" : n + " " + currency;

async function request(token: string, path: string, body?: unknown) {
  const form = body instanceof FormData;
  const response = await fetch(API_URL + "/historical-finance" + path, { method: body === undefined ? "GET" : "POST",
    headers: { Authorization: "Bearer " + token, ...(!form && body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "Service indisponible.");
  return data;
}
export default function HistoricalFinancePage() {
  const { token } = useToken();
  const [owners, setOwners] = useState<Owner[]>([]), [search, setSearch] = useState(""), [owner, setOwner] = useState("");
  const [filters, setFilters] = useState({ currency: "", kind: "", classification: "", state: "", category: "", from: "", to: "" });
  const [report, setReport] = useState<Report | null>(null), [offset, setOffset] = useState(0);
  const [kind, setKind] = useState(""), [source, setSource] = useState(""), [classification, setClassification] = useState("");
  const [reason, setReason] = useState(""), [amount, setAmount] = useState(""), [commission, setCommission] = useState("");
  const [net, setNet] = useState(""), [rate, setRate] = useState(""), [debit, setDebit] = useState("");
  const [evidenceId, setEvidenceId] = useState(""), [evidenceHash, setEvidenceHash] = useState(""), [evidenceUrl, setEvidenceUrl] = useState("");
  const [file, setFile] = useState<File | null>(null), [reference, setReference] = useState(""), [nature, setNature] = useState("");
  const [evidenceList, setEvidenceList] = useState<Evidence[]>([]), [evidenceOffset, setEvidenceOffset] = useState(0), [moreEvidence, setMoreEvidence] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null), [confirmation, setConfirmation] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  const clearPreview = () => { setPreview(null); setConfirmation(""); };
  async function run(fn: () => Promise<void>) {
    setBusy(true); setMessage("");
    try { await fn(); } catch (e) { setMessage(e instanceof Error ? e.message : "Service indisponible."); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (!token) return;
    let active = true;
    request(token, "/owners").then(data => { if (active) setOwners(data); })
      .catch(e => { if (active) setMessage(e.message); });
    return () => { active = false; };
  }, [token]);
  async function load(at = 0) {
    const params = new URLSearchParams({ owner, offset: String(at), limit: "50" });
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    setReport(await request(token, "/diagnostic?" + params)); setOffset(at); clearPreview();
  }
  function choose(row: Row) {
    setSource(row.sourceKind + ":" + row.sourceId); setKind(""); setClassification(""); clearPreview();
  }
  function proposal() {
    const split = source.split(":");
    return { requestId, owner, kind, sourceKind: split[0], sourceId: split[1], classification, reason,
      ...(evidenceId ? { evidenceId } : {}), ...(kind === "opening" ? { commission, sellerNet: net, rate } : {}),
      ...(kind === "withdrawal" ? { rate, walletDebit: debit } : {}),
      ...(["credit", "debit"].includes(kind) ? { amount } : {}) };
  }
  async function exportReport() {
    const r = await fetch(API_URL + "/historical-finance/export?owner=" + encodeURIComponent(owner),
      { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) throw new Error("Export indisponible.");
    const url = URL.createObjectURL(await r.blob()), a = document.createElement("a");
    a.href = url; a.download = "rapprochement-historique.json"; a.click(); URL.revokeObjectURL(url);
  }
  async function listEvidence(at: number) {
    const data = await request(token, "/evidence?offset=" + at);
    setEvidenceList(data.rows); setEvidenceOffset(at); setMoreEvidence(data.hasMore);
  }
  const updateFilter = (key: keyof typeof filters, value: string) => setFilters(old => ({ ...old, [key]: value }));
  const inputs: Array<[string, string, string, (value: string) => void]> = [];
  if (kind === "opening") inputs.push(["commission", "Commission", commission, setCommission], ["net", "Net vendeur", net, setNet], ["rate", "Taux historique", rate, setRate]);
  if (kind === "withdrawal") inputs.push(["debit", "Débit historique", debit, setDebit], ["rate", "Taux historique", rate, setRate]);
  if (["credit", "debit"].includes(kind)) inputs.push(["amount", "Montant en devise de base", amount, setAmount]);
  return <main className="mx-auto max-w-5xl space-y-5 p-3 [overflow-wrap:anywhere] md:p-6">
    <h1 className="text-2xl font-semibold">Soldes historiques</h1>
    <p>Diagnostic et décisions documentées. Les simulations ne modifient aucun solde. Les montants inconnus restent à examiner.</p>
    {message && <p role="status" className="rounded border p-3">{message}</p>}
    <section className="space-y-3 rounded border bg-white p-3">
      <h2 className="font-semibold">Périmètre</h2>
      <label className="block">Rechercher un vendeur<input className={field} value={search} onChange={e => setSearch(e.target.value)} /></label>
      <button className={button} disabled={busy} onClick={() => run(async () => setOwners(await request(token, "/owners?q=" + encodeURIComponent(search))))}>Rechercher</button>
      <label className="block">Portefeuille<select className={field} value={owner} onChange={e => {
        setOwner(e.target.value); setReport(null); setSource(""); clearPreview();
      }}><option value="">Choisir</option>{owners.map(o => <option key={o.owner} value={o.owner}>{o.label}</option>)}</select></label>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {(["currency", "kind", "classification", "state", "category", "from", "to"] as const).map(k =>
          <label key={k} className="block">{{ currency: "Devise", kind: "Type", classification: "Fiabilité", state: "État",
            category: "Catégorie d’anomalie", from: "Depuis", to: "Avant" }[k]}
            {k === "kind" || k === "classification" || k === "currency" ?
              <select className={field} value={filters[k]} onChange={e => updateFilter(k, e.target.value)}>
                <option value="">Tous</option>{(k === "kind" ? ["order", "withdrawal", "refund", "adjustment", "fee", "decision"] :
                  k === "classification" ? ["verified", "calculable", "estimated", "unknown", "conflict"] : ["USD", "CDF", "XOF", "FCFA"])
                  .map(v => <option key={v} value={v}>{display(v)}</option>)}
              </select> : <input className={field} type={k === "from" || k === "to" ? "date" : "text"} value={filters[k]}
                onChange={e => updateFilter(k, e.target.value)} />}</label>)}
      </div>
      <button className={button} disabled={!owner || busy} onClick={() => run(() => load())}>Afficher le diagnostic</button>
      <button className={button} disabled={!owner || busy} onClick={() => run(exportReport)}>Exporter le rapport complet</button>
    </section>
    {report && <>
      <section className="space-y-2 rounded border bg-white p-3">
        <h2 className="font-semibold">Solde et réservations</h2>
        <p>Solde calculé signé {money(report.balance?.modeledSigned, report.baseCurrency)}</p>
        <p>Disponible calculé {money(report.balance?.modeledWallet, report.baseCurrency)} · réservé {money(report.balance?.reserved, report.baseCurrency)}</p>
        <p>Corrections {money(report.balance?.historicalAdjustment, report.baseCurrency)} · {report.balance?.historicalBlocked ? "Portefeuille suspendu" : "Aucune suspension enregistrée"}</p>
        <p>{Object.entries(report.classificationSummary).map(([key, count]) => (labels[key] || key) + " · " + count).join(" | ")}</p>
        {report.totalsByCurrency.map(t => <p key={t.currency}>Paiements {money(t.recordedPaid, t.currency)} · retraits terminés {money(t.completedWithdrawals, t.currency)} · réservés {money(t.reservedWithdrawals, t.currency)}</p>)}
        {report.refunds.slice(0, 50).map(r => <p key={r.id}>Remboursement {r.id} · {money(Number(r.amount), r.currency)} · {r.state}</p>)}
        {report.adjustments.slice(0, 50).map(a => <p key={a.refundId}>Ajustement {a.refundId} · crédit {money(a.sellerCredit, a.currency)} · débit {money(a.sellerDebit, a.currency)} · créance restante {money(a.debtInitial - a.recovered, a.currency)}</p>)}
        {(report.refunds.length > 50 || report.adjustments.length > 50) && <p>Consulter l’export pour les autres remboursements et ajustements.</p>}
        {report.balance?.incomplete && <p>Historique incomplet. Le solde calculé peut inclure des estimations.</p>}
        <p className="break-all text-xs">Empreinte du périmètre {report.hash}</p>
      </section>
      <section className="space-y-2 rounded border bg-white p-3">
        <h2 className="font-semibold">Diagnostic des contributions</h2>
        {report.rows.map(r => <article key={r.id} className="border-t py-2">
          <p>{labels[r.sourceKind]} · {r.sourceId} · {labels[r.classification]} · {r.currency || "Devise inconnue"}</p>
          <p>{display(r.state)} · {r.date ? r.date.slice(0, 10) : "Date inconnue"} · {r.reasons.map(display).join(", ")}</p>
          {r.amount != null && <p>Montant {r.amount} {r.currency || "Devise inconnue"}</p>}
          {r.commission != null && <p>Commission {money(r.commission, r.currency || "")} · net {money(r.sellerNet, r.currency || "")}</p>}
          {r.conversionRate != null && <p>Taux enregistré {r.conversionRate} · {r.conversionDate ? r.conversionDate.slice(0, 10) : "Date inconnue"} · base {money(r.baseAmount, r.baseCurrency || "")}</p>}
          {["order", "withdrawal", "decision"].includes(r.sourceKind) &&
            <button className={button} onClick={() => choose(r)}>Préparer une décision</button>}
        </article>)}
        <p>{report.total ? offset + 1 : 0}–{Math.min(offset + 50, report.total)} sur {report.total}</p>
        <button className={button} disabled={busy || !offset} onClick={() => run(() => load(Math.max(0, offset - 50)))}>Précédent</button>
        <button className={button} disabled={busy || offset + 50 >= report.total} onClick={() => run(() => load(offset + 50))}>Suivant</button>
      </section>
      <section className="space-y-2 rounded border bg-white p-3">
        <h2 className="font-semibold">Anomalies et décisions</h2>
        {report.issues.map(i => <p key={i.id}>{i.severity} · {i.category} · {i.entity} · {i.action}</p>)}
        {report.decisions.map(d => <p key={d.id}>{d.kind} · {d.id} · {money(d.delta, d.currency)} · {labels[d.classification]}</p>)}
        {(report.issuesTruncated || report.decisionsTruncated) && <p>Affichage limité. Exporter le rapport complet pour consulter toutes les lignes.</p>}
      </section>
      <section className="space-y-3 rounded border bg-white p-3">
        <h2 className="font-semibold">Justificatif privé</h2>
        <label className="block">Nature du document<input className={field} maxLength={100} value={nature} onChange={e => setNature(e.target.value)} /></label>
        <label className="block">Référence du document<input className={field} value={reference} onChange={e => setReference(e.target.value)} /></label>
        <input className="block w-full min-w-0 max-w-full" aria-label="Fichier du justificatif privé" type="file"
          accept=".pdf,.jpg,.jpeg,.png,.webp,.gif" onChange={e => setFile(e.target.files?.[0] || null)} />
        <button className={button} disabled={busy || !file || !reference.trim() || !nature.trim()} onClick={() => run(async () => {
          const form = new FormData(); form.append("file", file!); form.append("reference", reference); form.append("nature", nature);
          const result = await request(token, "/evidence", form);
          setEvidenceId(result.id); setEvidenceHash(result.sha256); setEvidenceUrl(""); clearPreview();
        })}>Enregistrer le justificatif</button>
        <button className={button} disabled={busy} onClick={() => run(() => listEvidence(0))}>Consulter les justificatifs enregistrés</button>
        {evidenceList.map(e => <button key={e.id} className={button} onClick={() => { setEvidenceId(e.id); setEvidenceHash(e.sha256); setEvidenceUrl(""); clearPreview(); }}>{e.nature || "Document"} · {e.reference}</button>)}
        {evidenceOffset > 0 && <button className={button} disabled={busy} onClick={() => run(() => listEvidence(Math.max(0, evidenceOffset - 50)))}>Précédent</button>}
        {moreEvidence && <button className={button} disabled={busy} onClick={() => run(() => listEvidence(evidenceOffset + 50))}>Suivant</button>}
        <p>L’empreinte identifie le fichier. Sa fiabilité doit être vérifiée par l’administrateur.</p>
        {evidenceId && <><p className="break-all">SHA-256 {evidenceHash}</p>
          <button className={button} disabled={busy} onClick={() => run(async () => setEvidenceUrl((await request(token, "/evidence/" + evidenceId)).url))}>Préparer la consultation</button>
          {evidenceUrl && <a className="underline" href={evidenceUrl} target="_blank" rel="noreferrer">Examiner le document privé</a>}</>}
      </section>
      <form className="space-y-3 rounded border bg-white p-3" onSubmit={e => { e.preventDefault(); void run(async () => {
        setPreview(await request(token, "/simulate", proposal())); setConfirmation("");
      }); }}>
        <h2 className="font-semibold">Décision administrative</h2>
        <p>Source {source || "Sélectionner une contribution dans le diagnostic."}</p>
        <label className="block">Action<select className={field} required value={kind} onChange={e => { setKind(e.target.value); clearPreview(); }}>
          <option value="">Choisir</option>{Object.entries({ opening: "Ouverture de vente", withdrawal: "Justifier un retrait",
            credit: "Correction positive", debit: "Correction négative", compensation: "Correction compensatrice",
            hold: "Maintenir en attente", conflict: "Signaler une contradiction", resolve: "Lever une suspension justifiée" })
            .map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label className="block">Fiabilité<select className={field} required value={classification} onChange={e => { setClassification(e.target.value); clearPreview(); }}>
          <option value="">Choisir</option>{Object.entries(labels).filter(([k]) => ["verified", "calculable", "estimated", "unknown", "conflict"].includes(k))
            .map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        {inputs.map(([key, label, value, setter]) =>
          <label key={key} className="block">{label}<input className={field} required value={value} onChange={e => { setter(e.target.value); clearPreview(); }} /></label>)}
        <label className="block">Motif et provenance<textarea className={field} required maxLength={1000} value={reason} onChange={e => { setReason(e.target.value); clearPreview(); }} /></label>
        <button className={button} disabled={busy || !source || !kind || !classification}>Simuler sans modifier</button>
        {preview && <div className="space-y-2 border-t pt-2">
          <p>Impact {money(preview.impact, preview.currency)} · solde signé proposé {money(preview.proposedSignedBalance, preview.currency)}</p>
          {preview.details.platformImpact !== undefined && <p>Impact Cabunets {money(preview.details.platformImpact, preview.currency)}</p>}
          <p>Une approbation conserve la preuve et le motif dans le registre.</p>
          <input className={field} placeholder="APPROUVER LA DÉCISION" value={confirmation} onChange={e => setConfirmation(e.target.value)} />
          <button type="button" className={button} disabled={busy || confirmation !== "APPROUVER LA DÉCISION"} onClick={() => run(async () => {
            await request(token, "/approve", { proposal: proposal(), hash: preview.proposalHash, confirmation });
            setRequestId(crypto.randomUUID()); setSource(""); setKind(""); setReason(""); setClassification(""); clearPreview();
            await load(); setMessage("Décision enregistrée.");
          })}>Approuver la décision</button>
        </div>}
      </form>
    </>}
  </main>;
}
