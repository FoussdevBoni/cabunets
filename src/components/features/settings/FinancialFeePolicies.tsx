import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import useToken from "../../../hooks/auth/useToken";
import { API_URL } from "../../../utils/api";
import type { FinancialFeeQuote } from "../../../hooks/useFinancialFeeQuote";

type Tier = { from: string; until: string | null; fixed: string; percent: string; min: string | null; max: string | null };
type Rule = { provider: string; country: string; operator: string; currency: string; kind: string;
  from: string; until: string | null; source: string; sourceRef: string; verification: string;
  basis: string; rounding: string; taxPercent: string; tiers: Tier[] };
type Policy = { rules: Rule[]; payment: Record<string, number | null> | null;
  withdrawal: { shares: Record<string, number | null>; mode: string } | null };
type Version = { id: string; state: string; policy: Policy; at: string; reason: string;
  events: { action: string; actor: string; at: string; reason: string }[] };
type Store = { revision: number; activeId: string | null; versions: Version[] };
const emptyPolicy = (): Policy => ({ rules: [], payment: null, withdrawal: null });
const emptyTier = (): Tier => ({ from: "0", until: null, fixed: "", percent: "", min: null, max: null });
const emptyRule = (): Rule => ({ provider: "", country: "", operator: "", currency: "", kind: "",
  from: "", until: null, source: "", sourceRef: "", verification: "", basis: "", rounding: "",
  taxPercent: "", tiers: [emptyTier()] });
const inputClass = "block w-full border rounded px-3 py-2 text-sm";
const labels: Record<string, string> = { client: "Client", seller: "Vendeur", platform: "Cabunets" };

export default function FinancialFeePolicies() {
  const { token } = useToken();
  const [store, setStore] = useState<Store>({ revision: 0, activeId: null, versions: [] });
  const [selected, setSelected] = useState("");
  const [policy, setPolicy] = useState<Policy>(emptyPolicy);
  const [reason, setReason] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [simulation, setSimulation] = useState({ kind: "payment", provider: "", country: "", operator: "",
    currency: "", amount: "", commission: "", owner: "vendeur" });
  const [result, setResult] = useState<{ quote?: FinancialFeeQuote; message?: string } | null>(null);
  const url = API_URL + "/settings/fee-policies";
  const version = store.versions.find(v => v.id === selected);
  const editable = !version || version.state === "draft";
  const headers = { Authorization: "Bearer " + token };
  const load = useCallback(async () => {
    try {
      const { data } = await axios.get(API_URL + "/settings/fee-policies", { headers: { Authorization: "Bearer " + token } });
      setStore(data);
    } catch { setMessage("Impossible de charger les configurations."); }
  }, [token]);
  useEffect(() => { if (token) void load(); }, [token, load]);
  function select(id: string) {
    setSelected(id); setPolicy(structuredClone(store.versions.find(v => v.id === id)?.policy || emptyPolicy()));
    setConfirmation(""); setReason(""); setResult(null); setMessage("");
  }
  async function action(action: "create" | "edit" | "validate" | "activate" | "disable") {
    if (!reason.trim()) { setMessage("Une justification est requise."); return; }
    setBusy(true); setMessage("");
    try {
      const { data }: { data: Store } = await axios.post(url, { revision: store.revision, action,
        id: selected || undefined, policy: action === "create" || action === "edit" ? policy : undefined,
        reason, confirmation }, { headers });
      setStore(data);
      const next = action === "create" ? data.versions[data.versions.length - 1].id : selected;
      setSelected(next); setPolicy(structuredClone(data.versions.find(v => v.id === next)!.policy));
      setReason(""); setConfirmation(""); setMessage("Opération enregistrée.");
    } catch (e) {
      setMessage(axios.isAxiosError(e) ? e.response?.data?.message || "Opération impossible." : "Opération impossible.");
      await load();
    } finally { setBusy(false); }
  }
  function ruleChange(index: number, patch: Partial<Rule>) {
    setPolicy(p => ({ ...p, rules: p.rules.map((r, i) => i === index ? { ...r, ...patch } : r) }));
  }
  function tierChange(i: number, j: number, patch: Partial<Tier>) {
    ruleChange(i, { tiers: policy.rules[i].tiers.map((t, k) => k === j ? { ...t, ...patch } : t) });
  }
  async function simulate() {
    if (!selected) return;
    setBusy(true); setResult(null);
    try {
      const { data } = await axios.post(url + "/simulate", { id: selected, input: simulation }, { headers });
      setResult(data.quote ? { quote: data.quote } : { message: "Aucune règle applicable." });
    } catch (e) { setResult({ message: axios.isAxiosError(e) ? e.response?.data?.message || "Simulation impossible." : "Simulation impossible." }); }
    finally { setBusy(false); }
  }
  return <section className="bg-white border rounded-xl p-6 mb-6 space-y-5">
    <h2 className="text-lg font-bold">Politiques de frais financiers</h2>
    <p className="text-sm text-gray-600">Aucun tarif ni partage n’est activé automatiquement. Les montants sont exprimés dans la devise de la règle. Les périodes sont en UTC, avec une fin exclusive.</p>
    <p className="text-sm">Version active {store.activeId || "Aucune"}</p>
    <label className="block text-sm">Version
      <select className={inputClass} value={selected} onChange={e => select(e.target.value)}>
        <option value="">Nouveau brouillon</option>
        {store.versions.map(v => <option key={v.id} value={v.id}>{v.state} · {v.at} · {v.id.slice(0, 8)}</option>)}
      </select>
    </label>
    <fieldset disabled={!editable || busy} className="space-y-4">
      <legend className="font-semibold">Répartition</legend>
      <label className="block"><input type="checkbox" checked={!!policy.payment} onChange={e =>
        setPolicy(p => ({ ...p, payment: e.target.checked ? { client: null, seller: null, platform: null } : null }))} /> Gérer les paiements</label>
      {policy.payment && <div className="grid grid-cols-3 gap-3">{Object.entries(policy.payment).map(([k, v]) =>
        <label key={k} className="text-sm">{labels[k]} (%)<input type="number" min="0" max="100" step="0.01" className={inputClass}
          value={v ?? ""} onChange={e => setPolicy(p => ({ ...p, payment: { ...p.payment!, [k]: e.target.value === "" ? null : Number(e.target.value) } }))} /></label>)}</div>}
      <label className="block"><input type="checkbox" checked={!!policy.withdrawal} onChange={e =>
        setPolicy(p => ({ ...p, withdrawal: e.target.checked ? { shares: { seller: null, platform: null }, mode: "" } : null }))} /> Gérer les retraits</label>
      {policy.withdrawal && <>
        <div className="grid grid-cols-2 gap-3">{Object.entries(policy.withdrawal.shares).map(([k, v]) =>
          <label key={k} className="text-sm">{labels[k]} (%)<input type="number" min="0" max="100" step="0.01" className={inputClass}
            value={v ?? ""} onChange={e => setPolicy(p => ({ ...p, withdrawal: { ...p.withdrawal!, shares: {
              ...p.withdrawal!.shares, [k]: e.target.value === "" ? null : Number(e.target.value) } } }))} /></label>)}</div>
        <label className="block text-sm">Montant demandé
          <select className={inputClass} value={policy.withdrawal.mode} onChange={e => setPolicy(p => ({ ...p, withdrawal: { ...p.withdrawal!, mode: e.target.value } }))}>
            <option value="">Choisir</option><option value="A">A · Montant à transférer</option><option value="B">B · Montant à débiter</option>
          </select>
        </label>
      </>}
      <p className="text-xs text-gray-600">Chaque répartition doit totaliser 100 %. Les frais du retrait direct Cabunets sont supportés par Cabunets.</p>
      <h3 className="font-semibold">Grilles tarifaires</h3>
      {policy.rules.map((r, i) => <div key={i} className="border rounded-lg p-4 space-y-3">
        <div className="flex justify-between"><b>Règle {i + 1}</b><button type="button" className="underline text-red-700"
          onClick={() => setPolicy(p => ({ ...p, rules: p.rules.filter((_, j) => j !== i) }))}>Retirer</button></div>
        <div className="grid md:grid-cols-2 gap-3">
          {([["provider", "Prestataire"], ["country", "Pays (code à 3 lettres)"], ["operator", "Opérateur (code API)"],
            ["currency", "Devise"], ["from", "Début UTC ISO"], ["source", "Source tarifaire"],
            ["sourceRef", "Référence du justificatif"], ["taxPercent", "Taxe sur les frais (%)"]] as const).map(([k, label]) =>
            <label key={k} className="text-sm">{label}<input className={inputClass} value={r[k]}
              onChange={e => ruleChange(i, { [k]: e.target.value })} /></label>)}
          <label className="text-sm">Fin UTC ISO facultative<input className={inputClass} value={r.until || ""}
            onChange={e => ruleChange(i, { until: e.target.value || null })} /></label>
          {([
            ["kind", "Opération", [["payment", "Paiement"], ["withdrawal", "Retrait"]]],
            ["verification", "Vérification", [["public", "Public · simulation"], ["contract", "Contrat vérifié"]]],
            ["basis", "Base de calcul", [["principal", "Principal"], ["customer_total", "Total client"]]],
            ["rounding", "Arrondi", [["half_up", "Au plus proche, moitié vers le haut"]]]
          ] as const).map(([k, label, options]) => <label key={k} className="text-sm">{label}
            <select className={inputClass} value={r[k]} onChange={e => ruleChange(i, { [k]: e.target.value })}>
              <option value="">Choisir</option>{options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
            </select></label>)}
        </div>
        {r.tiers.map((t, j) => <div key={j} className="border-l pl-3 grid md:grid-cols-3 gap-2">
          {([["from", "De"], ["until", "Jusqu’à exclu"], ["fixed", "Frais fixes"], ["percent", "Pourcentage"],
            ["min", "Minimum facultatif"], ["max", "Maximum facultatif"]] as const).map(([k, label]) =>
            <label key={k} className="text-sm">{label}<input className={inputClass} value={t[k] ?? ""}
              onChange={e => tierChange(i, j, { [k]: e.target.value || (["until", "min", "max"].includes(k) ? null : "") })} /></label>)}
          {j > 0 && <button type="button" className="underline" onClick={() => ruleChange(i, { tiers: r.tiers.filter((_, n) => n !== j) })}>Retirer la tranche</button>}
        </div>)}
        <button type="button" className="underline" onClick={() => ruleChange(i, { tiers: [...r.tiers, emptyTier()] })}>Ajouter une tranche</button>
      </div>)}
      <button type="button" className="underline" onClick={() => setPolicy(p => ({ ...p, rules: [...p.rules, emptyRule()] }))}>Ajouter une règle</button>
    </fieldset>
    <label className="block text-sm">Justification<input className={inputClass} value={reason} onChange={e => setReason(e.target.value)} /></label>
    {version && ["validated", "active"].includes(version.state) && <label className="block text-sm">
      Saisir {version.state === "active" ? "DÉSACTIVER" : "ACTIVER"} pour confirmer
      <input className={inputClass} value={confirmation} onChange={e => setConfirmation(e.target.value)} /></label>}
    <div className="flex flex-wrap gap-3">
      {editable && <button disabled={busy} className="bg-primary text-white px-4 py-2 rounded" onClick={() => void action(version ? "edit" : "create")}>Enregistrer le brouillon</button>}
      {version && <button disabled={busy} className="border px-4 py-2 rounded" onClick={() => { setSelected(""); setConfirmation(""); setMessage("Copie prête à enregistrer comme nouveau brouillon."); }}>Copier vers un brouillon</button>}
      {version?.state === "draft" && <button disabled={busy} className="border px-4 py-2 rounded" onClick={() => void action("validate")}>Valider la version enregistrée</button>}
      {version?.state === "validated" && <button disabled={busy || confirmation !== "ACTIVER"} className="border px-4 py-2 rounded" onClick={() => void action("activate")}>Activer</button>}
      {version?.state === "active" && <button disabled={busy || confirmation !== "DÉSACTIVER"} className="border px-4 py-2 rounded" onClick={() => void action("disable")}>Désactiver</button>}
    </div>
    {version && <details><summary>Historique de la version</summary>{version.events.map((e, i) =>
      <p className="text-xs py-1" key={i}>{e.at} · {e.action} · {e.actor} · {e.reason}</p>)}</details>}
    {version && <details><summary>Simuler la version enregistrée</summary>
      <div className="grid md:grid-cols-2 gap-2 py-3">
        {Object.entries(simulation).map(([k, v]) => <label key={k} className="text-sm">{({
          kind: "Opération payment ou withdrawal", provider: "Prestataire", country: "Pays", operator: "Opérateur",
          currency: "Devise", amount: "Montant", commission: "Commission commerciale", owner: "vendeur ou cabunet"
        } as Record<string, string>)[k]}<input className={inputClass} value={v}
          onChange={e => setSimulation(s => ({ ...s, [k]: e.target.value }))} /></label>)}
      </div>
      <button disabled={busy} className="border px-4 py-2 rounded" onClick={() => void simulate()}>Simuler</button>
      {result && <div role="status" className="rounded border p-3 text-sm space-y-1">
        {result.message && <p>{result.message}</p>}
        {result.quote && <>
          <p className="font-semibold">Résultat estimé en {result.quote.currency}</p>
          <p>Montant de référence {result.quote.principal}</p>
          <p>Frais du prestataire {result.quote.estimatedFee}</p>
          {Object.entries(result.quote.parts).map(([actor, amount]) =>
            <p key={actor}>Part {labels[actor] || actor} {amount}</p>)}
          {result.quote.customerTotal !== undefined && <p>Total payé par le client {result.quote.customerTotal}</p>}
          {result.quote.sellerNet !== undefined && <p>Revenu net vendeur {result.quote.sellerNet}</p>}
          {result.quote.platformNet !== undefined && <p>Revenu commercial net Cabunets {result.quote.platformNet}</p>}
          {result.quote.transfer !== undefined && <p>Montant à transférer {result.quote.transfer}</p>}
          {result.quote.walletDebit !== undefined && <p>Débit du portefeuille {result.quote.walletDebit}</p>}
        </>}
      </div>}
    </details>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}
