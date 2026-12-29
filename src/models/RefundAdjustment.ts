import mongoose, { Schema } from "mongoose";

// Immutable settlement amounts, with separately recorded debt recoveries.
const schema = new Schema({
  refundId: { type: String, required: true, unique: true },
  sellerId: { type: String, required: true, index: true },
  currency: { type: String, required: true },
  sellerCredit: { type: Number, required: true, min: 0 },
  platformDebit: { type: Number, required: true, min: 0 },
  debtInitial: { type: Number, required: true, min: 0 },
  recovered: { type: Number, required: true, min: 0, default: 0 },
  sellerDebit: { type: Number, min: 0, default: 0 },
  platformCredit: { type: Number, min: 0, default: 0 },
  pendingSellerFee: { type: Number, min: 0, default: 0 },
  pendingPlatformFee: { type: Number, min: 0, default: 0 },
  feeEvidence: Schema.Types.Mixed,
  restitutionEvidence: Schema.Types.Mixed,
  feeConflict: { type: Boolean, default: false },
  policyId: { type: String, required: true },
  recoveries: [{ amount: Number, at: Date }]
}, { timestamps: true });
export const RefundAdjustment = mongoose.models.RefundAdjustment || mongoose.model("RefundAdjustment", schema);
