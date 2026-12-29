import mongoose, { Schema } from "mongoose";

const evidenceSchema = new Schema({
  owner: { type: String, required: true, immutable: true },
  attachment: { type: String, required: true, immutable: true },
  sha256: { type: String, required: true, immutable: true },
  reference: { type: String, required: true, immutable: true },
  nature: { type: String, immutable: true },
  createdAt: { type: Date, default: Date.now, immutable: true }
});
evidenceSchema.index({ owner: 1, sha256: 1 }, { unique: true });

// Les décisions appliquées sont immuables. Une rectification crée une autre décision.
const decisionSchema = new Schema({
  requestId: { type: String, required: true, unique: true, immutable: true },
  requestHash: { type: String, required: true, immutable: true },
  claimKey: { type: String, required: true, unique: true, immutable: true },
  owner: { type: String, required: true, index: true, immutable: true },
  kind: { type: String, enum: ["opening", "withdrawal", "credit", "debit", "compensation", "hold", "conflict", "resolve"], required: true, immutable: true },
  sourceKind: { type: String, enum: ["order", "withdrawal", "decision"], required: true, immutable: true },
  sourceId: { type: String, required: true, immutable: true },
  currency: { type: String, required: true, immutable: true },
  delta: { type: Number, required: true, immutable: true },
  classification: { type: String, enum: ["verified", "calculable", "estimated", "unknown", "conflict"], required: true, immutable: true },
  evidenceId: { type: Schema.Types.ObjectId, ref: "HistoricalEvidence", immutable: true },
  evidenceHash: { type: String, immutable: true },
  evidenceClaim: { type: String, immutable: true },
  reason: { type: String, required: true, immutable: true },
  version: { type: String, immutable: true },
  verifiedAt: { type: Date, immutable: true },
  snapshotHash: { type: String, required: true, immutable: true },
  actor: { type: String, required: true, immutable: true },
  approvedAt: { type: Date, required: true, immutable: true },
  details: { type: Schema.Types.Mixed, immutable: true }
}, { versionKey: false });
decisionSchema.index({ evidenceClaim: 1 }, { unique: true, sparse: true });
export const HistoricalEvidence = mongoose.models.HistoricalEvidence || mongoose.model("HistoricalEvidence", evidenceSchema);
export const HistoricalDecision = mongoose.models.HistoricalDecision || mongoose.model("HistoricalDecision", decisionSchema);
