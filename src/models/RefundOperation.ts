import mongoose, { Schema } from "mongoose";

// Une opération financière par référence fournisseur. Le dossier conserve sa propre identité.
const schema = new Schema({
  dossierId: { type: String, required: true, index: true },
  orderId: { type: String, required: true, index: true }, depositId: { type: String, required: true },
  sellerId: { type: String, required: true }, amount: { type: String, required: true },
  currency: { type: String, required: true }, allocation: { type: Schema.Types.Mixed, required: true },
  policyId: { type: String, required: true }, previousReference: String,
  state: { type: String, enum: ["APPROVED", "SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW", "COMPLETED", "FAILED", "CANCELLED"], required: true },
  active: { type: Boolean, required: true }, gatewayId: String, verifiedFinal: { type: Boolean, default: false },
  approvedBy: { type: String, required: true }, executedBy: String, nextCheckAt: Date, checkRequested: Boolean,
  history: [{ state: String, actor: String, at: Date, reason: String }]
}, { timestamps: true });
schema.index({ depositId: 1 }, { unique: true, name: "one_active_refund_operation", partialFilterExpression: { active: true } });
schema.index({ state: 1, nextCheckAt: 1 });
export const RefundOperation = mongoose.models.RefundOperation || mongoose.model("RefundOperation", schema);
