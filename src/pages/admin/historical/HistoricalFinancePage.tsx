import { useEffect, useRef, useState } from "react";
import useToken from "../../../hooks/auth/useToken";
import { API_URL } from "../../../utils/api";

type Owner = { owner: string; label: string; active?: boolean; pendingWithdrawals?: number | null };
type OwnerPage = { rows: Owner[]; nextCursor: string | null };
type Row = { id: string; sourceKind: string; sourceId: string; currency: string | null; date: string | null;
  classification: string; reasons: string[]; state: string; amount?: number | string | null; commission?: number | null;
  sellerNet?: number | null; baseCurrency?: string | null; baseAmount?: number | null; conversionRate?: number | null; conversionDate?: string | null };
type Balance = { currency: string; modeledSigned: number | null; modeledWallet: number | null; available: number | null;
  historicalAdjustment: number; historicalBlocked: boolean; reserved: number; incomplete: boolean };
type Report = { hash: string; owner: string; canManage?: boolean; baseCurrency: string; balance: Balance | null; rows: Row[]; total: number;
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
const labels: Record<string, string> = { verified: "Vérifié", calculable: "Calculable", estimated: "Estimé",
  unknown: "Indéterminable", conflict: "Contradictoire", order: "Commande", withdrawal: "Retrait", decision: "Décision",
  refund: "Remboursement", adjustment: "Ajustement", fee: "Frais", COMPLETED: "Terminé", DELIVERED: "Livré",
  PENDING: "En attente", ACCEPTED: "Accepté", REJECTED: "Rejeté", uncertain: "Résultat incertain", opening: "Ouverture",
  commission_missing: "Commission historique absente", exchange_snapshot_missing: "Taux historique absent",
  financial_date_missing: "Date financière inconnue", payment_evidence_missing: "Preuve du paiement manquante",
  fees_unknown: "Frais inconnus", snapshot_conflict: "Valeurs contradictoires", duplicate_deposit: "Paiement référencé plusieurs fois",
  paid_not_eligible: "Paiement sans vente éligible", already_opened: "Ouverture existante", negative_amount: "Montant négatif",
  withdrawal_snapshot_missing: "Conditions du retrait à vérifier", withdrawal_evidence_missing: "Preuve du paiement à vérifier",
  withdrawal_uncertain_reserved: "Retrait incertain et réservé", refund_conflict: "Remboursement contradictoire",
  refund_uncertain: "Remboursement incertain", refund_fee_unknown: "Frais de remboursement inconnus",
  adjustment_conflict: "Ajustement contradictoire" };
const display = (value: string) => labels[value] || value;
const money = (n: number | null | undefined, currency: string) => n == null ? "Inconnu" :
  new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(n) + " " + currency;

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
  const [owners, setOwners] = useState<Owner[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState(""), [directoryRefresh, setDirectoryRefresh] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [directoryLoading, setDirectoryLoading] = useState(true), [directoryError, setDirectoryError] = useState("");
  const directoryGeneration = useRef(0);
  const [owner, setOwner] = useState<Owner | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState({ currency: "", kind: "withdrawal", classification: "", state: "", category: "withdrawal_snapshot_missing", from: "", to: "" });
  const [appliedFilters, setAppliedFilters] = useState(filters);
  const [advanced, setAdvanced] = useState(false);
  const [selected, setSelected] = useState<Row | null>(null);
  const [showActions, setShowActions] = useState(false);
  const [kind, setKind] = useState(""), [classification, setClassification] = useState("");
  const [reason, setReason] = useState(""), [amount, setAmount] = useState("");
  const [commission, setCommission] = useState(""), [net, setNet] = useState("");
  const [rate, setRate] = useState(""), [debit, setDebit] = useState("");
  const [file, setFile] = useState<File | null>(null), [reference, setReference] = useState(""), [nature, setNature] = useState("");
  const [evidence, setEvidence] = useState<Evidence | null>(null), [evidenceUrl, setEvidenceUrl] = useState("");
  const [evidenceList, setEvidenceList] = useState<Evidence[]>([]), [evidenceOffset, setEvidenceOffset] = useState(0), [moreEvidence, setMoreEvidence] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null), [confirmation, setConfirmation] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  const decisionHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (selected) {
      decisionHeading.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      decisionHeading.current?.focus({ preventScroll: true });
    }
  }, [selected]);
  const clearPreview = () => { setPreview(null); setConfirmation(""); };
  const resetDecision = () => {
    setSelected(null); setShowActions(false); setKind(""); setClassification(""); setReason(""); setAmount("");
    setCommission(""); setNet(""); setRate(""); setDebit(""); setEvidence(null); setEvidenceUrl("");
    setFile(null); setReference(""); setNature(""); setShowEvidence(false); setEvidenceList([]);
    setRequestId(crypto.randomUUID()); clearPreview();
  };
  async function run(fn: () => Promise<void>) {
    setBusy(true); setMessage("");
    try { await fn(); } catch (e) { setMessage(e instanceof Error ? e.message : "Service indisponible."); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const generation = ++directoryGeneration.current;
    if (!token) { setDirectoryLoading(false); return; }
    setDirectoryLoading(true); setDirectoryError(""); setOwners([]); setNextCursor(null);
    request(token, "/owners-page?q=" + encodeURIComponent(query)).then((data: OwnerPage) => {
      if (generation === directoryGeneration.current) { setOwners(data.rows); setNextCursor(data.nextCursor); }
    }).catch(e => {
      if (generation === directoryGeneration.current) setDirectoryError(e.message || "Impossible de charger les vendeurs.");
    }).finally(() => { if (generation === directoryGeneration.current) setDirectoryLoading(false); });
    return () => { ++directoryGeneration.current; };
  }, [token, query, directoryRefresh]);
  async function moreOwners() {
    if (!nextCursor || directoryLoading) return;
    const generation = directoryGeneration.current;
    setDirectoryLoading(true); setDirectoryError("");
    try {
      const data: OwnerPage = await request(token, "/owners-page?q=" + encodeURIComponent(query) + "&cursor=" + encodeURIComponent(nextCursor));
      if (generation === directoryGeneration.current) { setOwners(old => [...old, ...data.rows]); setNextCursor(data.nextCursor); }
    } catch (e) {
      if (generation === directoryGeneration.current) setDirectoryError(e instanceof Error ? e.message : "Impossible de charger les vendeurs.");
    } finally { if (generation === directoryGeneration.current) setDirectoryLoading(false); }
  }
  async function load(who: Owner, currentFilters = appliedFilters, at = 0) {
    const params = new URLSearchParams({ owner: who.owner, offset: String(at), limit: "50" });
    for (const [k, v] of Object.entries(currentFilters)) if (v) params.set(k, v);
    const data = await request(token, "/diagnostic?" + params);
    setReport(data); setOffset(at); setAppliedFilters(currentFilters); resetDecision();
  }
  async function selectOwner(who: Owner) {
    setOwner(who); setReport(null); resetDecision();
    await load(who);
  }
  function choose(row: Row) {
    resetDecision(); setSelected(row);
    setKind(row.sourceKind === "withdrawal" && ["COMPLETED", "ACCEPTED", "PENDING", "uncertain"].includes(row.state) &&
      row.reasons.includes("withdrawal_snapshot_missing") ? "withdrawal" : "");
  }
  function proposal() {
    if (!selected || !owner) throw new Error("Choisissez une opération.");
    return { requestId, owner: owner.owner, kind, sourceKind: selected.sourceKind, sourceId: selected.sourceId,
      classification, reason, ...(evidence ? { evidenceId: evidence.id } : {}),
      ...(kind === "opening" ? { commission, sellerNet: net, rate } : {}),
      ...(kind === "withdrawal" ? { rate, walletDebit: debit } : {}),
      ...(["credit", "debit"].includes(kind) ? { amount } : {}) };
  }
  async function listEvidence(at: number) {
    const data = await request(token, "/evidence?offset=" + at);
    setEvidenceList(data.rows); setEvidenceOffset(at); setMoreEvidence(data.hasMore);
  }
  async function exportReport() {
    if (!owner) return;
    const r = await fetch(API_URL + "/historical-finance/export?owner=" + encodeURIComponent(owner.owner),
      { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) throw new Error("Export indisponible.");
    const url = URL.createObjectURL(await r.blob()), a = document.createElement("a");
    a.href = url; a.download = "rapprochement-historique.json"; a.click(); URL.revokeObjectURL(url);
  }
  const changeFilter = (key: keyof typeof filters, value: string) => setFilters(old => ({ ...old, [key]: value }));
  const actionLabels: Record<string, string> = { withdrawal: "Justifier un retrait", opening: "Ouverture de vente",
    credit: "Correction positive", debit: "Correction négative", compensation: "Correction compensatrice",
    hold: "Maintenir en attente", conflict: "Signaler une contradiction", resolve: "Lever une suspension justifiée" };
  const needsProof = !["hold", "conflict"].includes(kind);
  const panel = "rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:p-6";
  const btn = "inline-flex items-center justify-center rounded-xl bg-primary px-4 py-2.5 font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50";
  const secondary = "inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2.5 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50";
  const dateLabel = (d: string | null) => d ? d.slice(0, 10).split("-").reverse().join("/") : "Date inconnue";
  const amountLabel = (r: Row) => r.amount == null ? "Montant inconnu" :
    new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(Number(r.amount)) + " " + (r.currency || "");
  return <main className="mx-auto max-w-6xl space-y-5 p-3 text-slate-800 md:p-6">
    <header>
      <p className="text-sm font-medium text-primary">Administration · Finances</p>
      <h1 className="mt-1 text-2xl font-bold md:text-3xl">Vérification des anciens soldes</h1>
      <p className="mt-2 max-w-3xl text-slate-600">Retrouvez un portefeuille, vérifiez ses anciennes opérations et enregistrez une décision avec un justificatif.</p>
    </header>
    {message && <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-slate-800">{message}</p>}
    <section className={panel}>
      <h2 className="text-lg font-semibold">1. Choisir un vendeur</h2>
      <p className="mt-1 text-sm text-slate-600">Les vendeurs sont affichés ci-dessous. Recherchez par nom ou adresse e-mail pour retrouver un compte.</p>
      <form className="mt-4 flex flex-wrap gap-2" onSubmit={e => {
        e.preventDefault(); setQuery(search.trim()); setDirectoryRefresh(n => n + 1);
      }}>
        <input aria-label="Nom ou e-mail du vendeur" className={field + " min-w-0 flex-1"} placeholder="Rechercher un vendeur…"
          value={search} onChange={e => setSearch(e.target.value)} />
        <button className={btn}>Rechercher</button>
      </form>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Liste des vendeurs</h3>
        <button type="button" disabled={busy} onClick={() => void run(() => selectOwner({ owner: "cabunet", label: "Cabunets" }))}
          className={owner?.owner === "cabunet" ? btn : secondary}>Portefeuille Cabunets</button>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {owners.map(o => <button key={o.owner} type="button" disabled={busy} onClick={() => void run(() => selectOwner(o))}
          aria-pressed={owner?.owner === o.owner} className={"flex items-center gap-3 rounded-xl border p-3 text-left transition hover:border-orange-400 disabled:opacity-60 " +
            (owner?.owner === o.owner ? "border-primary bg-orange-50" : "border-slate-200 bg-white")}>
          <span aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-100 font-semibold text-orange-800">{o.label.slice(0, 2).toUpperCase()}</span>
          <span className="min-w-0 flex-1"><span className="block break-words font-semibold">{o.label}</span>
            <span className="mt-1 flex flex-wrap gap-1 text-xs">
              <span className="rounded-full bg-slate-100 px-2 py-1 text-slate-700">Vendeur</span>
              {o.pendingWithdrawals === null ? <span className="rounded-full bg-slate-100 px-2 py-1">Statut indisponible</span> :
                !!o.pendingWithdrawals && <span className="rounded-full bg-amber-100 px-2 py-1 font-medium text-amber-900">{o.pendingWithdrawals} retrait{o.pendingWithdrawals > 1 ? "s" : ""} à vérifier</span>}
            </span>
          </span>
        </button>)}
      </div>
      {directoryLoading && <p role="status" className="mt-3 text-sm text-slate-600">Chargement des vendeurs…</p>}
      {directoryError && <div role="alert" className="mt-3 rounded-xl bg-amber-50 p-3 text-sm">
        Impossible de charger la liste. {directoryError} <button className="font-medium underline" onClick={() => setDirectoryRefresh(n => n + 1)}>Réessayer</button>
      </div>}
      {!directoryLoading && !directoryError && !owners.length && <p className="mt-3 text-sm text-slate-600">Aucun vendeur ne correspond à cette recherche. Essaie une partie du nom ou de l’e-mail.</p>}
      {nextCursor && <button type="button" className={secondary + " mt-3"} disabled={directoryLoading} onClick={() => void moreOwners()}>Afficher plus de vendeurs</button>}
    </section>
    {busy && <p role="status" className="text-sm text-slate-600">Chargement en cours…</p>}
    {owner && report && <>
      <section className={panel}>
        <h2 className="text-lg font-semibold">2. Examiner · {owner.label}</h2>
        {report.canManage !== true && <p className="mt-2 rounded-lg bg-blue-50 p-3 text-sm text-blue-950">Consultation disponible. Les modifications de soldes sont désactivées.</p>}
        {report.balance?.incomplete && <p className="mt-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Certaines informations anciennes sont incomplètes. Le solde ci-dessous peut être estimé.</p>}
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          {[["Disponible calculé", money(report.balance?.modeledWallet, report.baseCurrency)],
            ["Montant réservé", money(report.balance?.reserved, report.baseCurrency)],
            ["État du portefeuille", report.balance?.historicalBlocked ? "Suspendu" : "Sans suspension enregistrée"]].map(([label, value]) =>
            <div key={label} className="rounded-xl bg-slate-50 p-3"><p className="text-sm text-slate-600">{label}</p><p className="mt-1 font-semibold">{value}</p></div>)}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {[["withdrawal", "withdrawal_snapshot_missing", "Retraits à vérifier"], ["withdrawal", "", "Tous les retraits"], ["", "", "Toutes les opérations"]].map(([value, category, label]) =>
            <button key={label} className={appliedFilters.kind === value && appliedFilters.category === category ? btn : secondary} disabled={busy}
              onClick={() => void run(async () => {
                const f = { currency: "", kind: value, classification: "", state: "", category, from: "", to: "" };
                setFilters(f); await load(owner, f);
              })}>{label}</button>)}
          <button className={secondary} aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>Filtres avancés</button>
          <button className={secondary} disabled={busy} onClick={() => void run(exportReport)}>Exporter le rapport</button>
        </div>
        {advanced && <div className="mt-4 space-y-3 rounded-xl border p-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {(["kind", "currency", "classification", "state", "category", "from", "to"] as const).map(k =>
              <label className="text-sm" key={k}>{{ kind: "Type", currency: "Devise", classification: "Fiabilité", state: "État",
                category: "Catégorie d’anomalie", from: "Depuis", to: "Avant" }[k]}
                {k === "kind" || k === "currency" || k === "classification" ?
                  <select className={field} value={filters[k]} onChange={e => changeFilter(k, e.target.value)}>
                    <option value="">Tous</option>{(k === "kind" ? ["order", "withdrawal", "refund", "adjustment", "fee", "decision"] :
                    k === "currency" ? ["USD", "CDF", "XOF", "FCFA"] : ["verified", "calculable", "estimated", "unknown", "conflict"])
                    .map(v => <option key={v} value={v}>{display(v)}</option>)}
                  </select> : <input className={field} type={k === "from" || k === "to" ? "date" : "text"}
                    value={filters[k]} onChange={e => changeFilter(k, e.target.value)} />}
              </label>)}
          </div>
          <button className={btn} disabled={busy} onClick={() => void run(() => load(owner, filters))}>Appliquer les filtres</button>
        </div>}
        <div className="mt-5 space-y-2">
          <h3 className="font-semibold">Opérations enregistrées</h3>
          {!report.rows.length && <p className="rounded-xl bg-slate-50 p-4 text-slate-600">Aucune opération ne correspond à ces filtres.</p>}
          {report.rows.map(r => <article key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-3">
            <div className="min-w-0">
              <p className="font-semibold">{display(r.sourceKind)} · {amountLabel(r)}</p>
              <p className="text-sm text-slate-600">{dateLabel(r.date)} · {display(r.state)} · {display(r.classification)}</p>
              {r.reasons.length > 0 && <p className="mt-1 text-sm text-amber-800">{r.reasons.map(display).join(" · ")}</p>}
              <p className="break-all text-xs text-slate-500">Référence {r.sourceId}</p>
            </div>
            {["order", "withdrawal", "decision"].includes(r.sourceKind) &&
              <button className={secondary} disabled={busy} onClick={() => choose(r)}>{report.canManage === true ? "Vérifier" : "Voir les détails"}</button>}
          </article>)}
          <div className="flex flex-wrap items-center gap-2">
            <button className={secondary} disabled={busy || !offset} onClick={() => void run(() => load(owner, appliedFilters, Math.max(0, offset - 50)))}>Précédent</button>
            <span className="text-sm text-slate-600">{report.total ? offset + 1 : 0}–{Math.min(offset + 50, report.total)} sur {report.total}</span>
            <button className={secondary} disabled={busy || offset + 50 >= report.total} onClick={() => void run(() => load(owner, appliedFilters, offset + 50))}>Suivant</button>
          </div>
        </div>
        <details className="mt-4 rounded-xl border p-3">
          <summary className="cursor-pointer font-medium">Voir les détails du bilan et les décisions</summary>
          <div className="mt-3 space-y-2 text-sm">
            <p>Solde signé · {money(report.balance?.modeledSigned, report.baseCurrency)} · corrections · {money(report.balance?.historicalAdjustment, report.baseCurrency)}</p>
            {report.totalsByCurrency.map(t => <p key={t.currency}>Paiements {money(t.recordedPaid, t.currency)} · retraits terminés {money(t.completedWithdrawals, t.currency)} · réservés {money(t.reservedWithdrawals, t.currency)}</p>)}
            {report.refunds.slice(0, 50).map(r => <p key={r.id}>Remboursement {r.id} · {money(Number(r.amount), r.currency)} · {r.state}</p>)}
            {report.adjustments.slice(0, 50).map(a => <p key={a.refundId}>Ajustement {a.refundId} · crédit {money(a.sellerCredit, a.currency)} · débit {money(a.sellerDebit, a.currency)} · reste {money(a.debtInitial - a.recovered, a.currency)}</p>)}
            {report.issues.map(i => <p key={i.id}>{i.severity} · {i.category} · {i.entity} · {i.action}</p>)}
            {report.decisions.map(d => <p key={d.id}>{d.kind} · {d.id} · {money(d.delta, d.currency)} · {display(d.classification)}</p>)}
            {(report.issuesTruncated || report.decisionsTruncated || report.refunds.length > 50 || report.adjustments.length > 50) && <p>Consultez l’export pour les détails supplémentaires.</p>}
            <p className="break-all text-slate-500">Empreinte {report.hash}</p>
          </div>
        </details>
      </section>
      {selected && <section className={panel}>
        <h2 ref={decisionHeading} tabIndex={-1} className="scroll-mt-4 text-lg font-semibold">3. Vérifier l’opération</h2>
        <div className="mt-3 rounded-xl bg-slate-50 p-3">
          <p className="font-semibold">{display(selected.sourceKind)} · {amountLabel(selected)}</p>
          <p className="text-sm text-slate-600">{dateLabel(selected.date)} · {display(selected.state)}</p>
          <p className="break-all text-xs text-slate-500">Référence {selected.sourceId}</p>
        </div>
        {report.canManage === true ? <form className="mt-4 space-y-4" onSubmit={e => { e.preventDefault(); void run(async () => {
          setPreview(await request(token, "/simulate", proposal())); setConfirmation("");
        }); }}>
          {kind === "withdrawal" && <div className="rounded-xl bg-blue-50 p-3 text-sm text-blue-950">
            <p className="font-semibold">Justifier ce retrait</p>
            <p className="mt-1">Vérifiez le résultat et le montant auprès de Cabupay. Ajoutez le justificatif et les conditions réellement appliquées. Si le paiement reste incertain, ne le validez pas comme vérifié.</p>
          </div>}
          {kind === "withdrawal" && !showActions ? <button type="button" className={secondary} onClick={() => setShowActions(true)}>Changer d’action</button> : <label className="block font-medium">Que souhaitez-vous faire ?
            <select className={field} required value={kind} onChange={e => { setKind(e.target.value); clearPreview(); }}>
              <option value="">Choisir une action</option>
              {Object.entries(actionLabels).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>}
          {kind && <>
            <label className="block font-medium">Comment les informations ont-elles été établies ?
              <select className={field} required value={classification} onChange={e => { setClassification(e.target.value); clearPreview(); }}>
                <option value="">Choisir</option>{[["verified", "Confirmées par un justificatif"], ["calculable", "Calculables à partir du justificatif"],
                  ["estimated", "Estimées"], ["unknown", "Inconnues"], ["conflict", "Contradictoires"]].map(([v, l]) =>
                  <option key={v} value={v}>{l}</option>)}
              </select>
              {kind === "withdrawal" && <span className="mt-1 block text-sm font-normal text-slate-600">Pour justifier un retrait, seules des informations confirmées ou calculables peuvent être approuvées.</span>}
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              {kind === "opening" && ([["Commission", commission, setCommission], ["Net vendeur", net, setNet], ["Taux historique", rate, setRate]] as const).map(([l, v, s]) =>
                <label key={l}>{l}<input className={field} required value={v} onChange={e => { s(e.target.value); clearPreview(); }} /></label>)}
              {kind === "withdrawal" && ([["Débit du portefeuille", debit, setDebit], ["Taux historique", rate, setRate]] as const).map(([l, v, s]) =>
                <label key={l}>{l}<input className={field} required value={v} onChange={e => { s(e.target.value); clearPreview(); }} />
                  <span className="mt-1 block text-sm text-slate-600">{l === "Débit du portefeuille" ? "Montant total réellement déduit, frais compris s’il y en avait." : "Taux appliqué à l’époque, en unités de la devise du retrait pour une unité de la devise de base."}</span>
                </label>)}
              {["credit", "debit"].includes(kind) && <label>Montant en devise de base<input className={field} required value={amount}
                onChange={e => { setAmount(e.target.value); clearPreview(); }} /></label>}
            </div>
            {needsProof && <div className="rounded-xl border border-slate-200 p-3">
              <h3 className="font-semibold">Justificatif privé</h3>
              <p className="text-sm text-slate-600">Joignez une preuve fiable ou réutilisez un document enregistré.</p>
              {evidence && <p className="mt-2 break-all text-sm text-green-700">Document sélectionné · {evidence.reference}</p>}
              <button type="button" className={secondary + " mt-2"} onClick={() => setShowEvidence(!showEvidence)} aria-expanded={showEvidence}>Choisir un justificatif</button>
              {showEvidence && <div className="mt-3 space-y-3">
                <button type="button" className={secondary} disabled={busy} onClick={() => void run(() => listEvidence(0))}>Documents enregistrés</button>
                {evidenceList.map(ev => <button type="button" key={ev.id} className={secondary} onClick={() => {
                  setEvidence(ev); setEvidenceUrl(""); clearPreview(); }}> {ev.nature || "Document"} · {ev.reference}</button>)}
                {evidenceOffset > 0 && <button type="button" className={secondary} disabled={busy} onClick={() => void run(() => listEvidence(Math.max(0, evidenceOffset - 50)))}>Précédent</button>}
                {moreEvidence && <button type="button" className={secondary} disabled={busy} onClick={() => void run(() => listEvidence(evidenceOffset + 50))}>Suivant</button>}
                <label className="block">Nature du document<input className={field} value={nature} maxLength={100} onChange={e => setNature(e.target.value)} /></label>
                <label className="block">Référence du document<input className={field} value={reference} onChange={e => setReference(e.target.value)} /></label>
                <input aria-label="Fichier du justificatif privé" className="block max-w-full" type="file" accept=".pdf,.jpg,.jpeg,.png,.webp,.gif" onChange={e => setFile(e.target.files?.[0] || null)} />
                <button type="button" className={secondary} disabled={busy || !file || !nature.trim() || !reference.trim()} onClick={() => void run(async () => {
                  const form = new FormData(); form.append("file", file!); form.append("reference", reference); form.append("nature", nature);
                  const result = await request(token, "/evidence", form);
                  setEvidence({ id: result.id, sha256: result.sha256, reference: result.reference || reference, nature });
                  setEvidenceUrl(""); clearPreview();
                })}>Enregistrer le justificatif</button>
              </div>}
              {evidence && <div className="mt-3 space-y-2">
                <p className="break-all text-xs text-slate-500">SHA-256 {evidence.sha256}</p>
                <button type="button" className={secondary} disabled={busy} onClick={() => void run(async () =>
                  setEvidenceUrl((await request(token, "/evidence/" + evidence.id)).url))}>Préparer la consultation</button>
                {evidenceUrl && <a className="ml-2 underline" href={evidenceUrl} target="_blank" rel="noreferrer">Examiner le document privé</a>}
              </div>}
            </div>}
            <label className="block font-medium">Motif et provenance des informations
              <textarea className={field} required maxLength={1000} value={reason} onChange={e => { setReason(e.target.value); clearPreview(); }} />
            </label>
            <button className={btn} disabled={busy || !classification || (needsProof && !evidence)}>Simuler sans modifier</button>
          </>}
          {preview && <div className="space-y-3 rounded-xl border border-blue-200 bg-blue-50 p-4">
            <h3 className="font-semibold">4. Vérifier avant approbation</h3>
            <p>Impact · {money(preview.impact, preview.currency)} · solde proposé · {money(preview.proposedSignedBalance, preview.currency)}</p>
            {preview.details.platformImpact !== undefined && <p>Impact Cabunets · {money(preview.details.platformImpact, preview.currency)}</p>}
            <p className="text-sm">La simulation ne modifie aucun solde. L’approbation enregistre la décision et son justificatif.</p>
            <label className="block">Pour confirmer, saisissez APPROUVER LA DÉCISION
              <input className={field} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
            </label>
            <button type="button" className={btn} disabled={busy || confirmation !== "APPROUVER LA DÉCISION"} onClick={() => void run(async () => {
              await request(token, "/approve", { proposal: proposal(), hash: preview.proposalHash, confirmation });
              try { await load(owner, appliedFilters, offset); setMessage("Décision enregistrée."); }
              catch { setMessage("Décision enregistrée. Actualisez la page pour retrouver le bilan à jour."); }
            })}>Approuver la décision</button>
          </div>}
        </form> : <p className="mt-3 text-sm text-slate-600">Aucune modification de solde n’est possible dans ce mode.</p>}
      </section>}
    </>}
  </main>;
}
