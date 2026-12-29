import mongoose, { Schema } from "mongoose";
import { randomUUID } from "crypto";
import { FeePolicy, PolicyVersion, quoteFees, validatePolicy } from "./financialFeeEngine";
import { ConflictError, ValidationError } from "../../utils/errors";

type Store = { _id: string; revision: number; activeId: string | null; versions: PolicyVersion[] };
const schema = new Schema<Store>({
  _id: String, revision: { type: Number, required: true }, activeId: { type: String, default: null },
  versions: { type: Schema.Types.Mixed, default: [] }
}, { versionKey: false });
const PolicyStore = mongoose.models.FinancialFeePolicyStore ||
  mongoose.model<Store>("FinancialFeePolicyStore", schema);
const key = "financial-fees";
export async function readPolicies(): Promise<Store> {
  const doc = await PolicyStore.findById(key).lean() as Store | null;
  return doc || { _id: key, revision: 0, activeId: null, versions: [] };
}
export async function activePolicy() {
  const store = await readPolicies();
  const active = store.versions.find(v => v.id === store.activeId && v.state === "active");
  if (store.activeId && !active) throw new ConflictError("Configuration active incohérente.");
  return active || null;
}
export async function currentFeeQuote(input: Parameters<typeof quoteFees>[1]) {
  return quoteFees(await activePolicy(), input);
}

export async function changePolicies(input: {
  revision: number; action: "create" | "edit" | "validate" | "activate" | "disable";
  id?: string; policy?: FeePolicy; reason: string; confirmation?: string;
}, actor: string) {
  if (!actor || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
    typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 300)
    throw new ValidationError("Version et justification requises.");
  const store = await readPolicies();
  if (store.revision !== input.revision) throw new ConflictError("La configuration a changé. Actualisez.");
  const now = new Date().toISOString(), reason = input.reason.trim();
  const event = { action: input.action, actor, at: now, reason };
  const v = store.versions.find(x => x.id === input.id);
  if (input.action === "create") {
    if (!input.policy || typeof input.policy !== "object" || store.versions.length >= 100)
      throw new ValidationError("Brouillon invalide ou historique complet.");
    // Bound unvalidated drafts as well as validated versions.
    if (Buffer.byteLength(JSON.stringify(input.policy)) > 100000) throw new ValidationError("Brouillon trop volumineux.");
    store.versions.push({ id: randomUUID(), state: "draft", policy: input.policy, author: actor, at: now, reason, events: [event] });
  } else {
    if (!v) throw new ValidationError("Version introuvable.");
    if (input.action === "edit") {
      if (v.state !== "draft" || !input.policy || Buffer.byteLength(JSON.stringify(input.policy)) > 100000)
        throw new ValidationError("Seul un brouillon peut être modifié.");
      v.policy = input.policy;
    } else if (input.action === "validate") {
      if (v.state !== "draft") throw new ValidationError("Brouillon requis.");
      validatePolicy(v.policy, true);
      v.state = "validated";
    } else if (input.action === "activate") {
      if (v.state !== "validated" || input.confirmation !== "ACTIVER")
        throw new ValidationError("Version validée et confirmation explicite requises.");
      validatePolicy(v.policy, true);
      const previous = store.versions.find(x => x.id === store.activeId);
      if (previous) { previous.state = "disabled"; previous.events.push({ ...event, action: "replaced" }); }
      v.state = "active"; store.activeId = v.id;
    } else if (input.action === "disable") {
      if (v.state !== "active" || store.activeId !== v.id || input.confirmation !== "DÉSACTIVER")
        throw new ValidationError("Confirmation de désactivation requise.");
      v.state = "disabled"; store.activeId = null;
    } else throw new ValidationError("Action inconnue.");
    v.events.push(event);
  }
  if (Buffer.byteLength(JSON.stringify(store)) > 8000000) throw new ValidationError("Historique complet.");
  if (!store.revision) {
    try { await PolicyStore.create({ ...store, revision: 1 }); }
    catch (e: any) { if (e?.code === 11000) throw new ConflictError("La configuration a changé. Actualisez."); throw e; }
  } else {
    const changed = await PolicyStore.updateOne({ _id: key, revision: input.revision },
      { $set: { activeId: store.activeId, versions: store.versions }, $inc: { revision: 1 } });
    if (!changed.matchedCount) throw new ConflictError("La configuration a changé. Actualisez.");
  }
  return { ...store, revision: store.revision + 1 };
}
