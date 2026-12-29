import mongoose, { Schema } from "mongoose";

const policySchema = new Schema({
  state: { type: String, enum: ["draft", "active", "retired"], required: true },
  deadlineHours: { type: Number, required: true }, allowDelivered: { type: Boolean, required: true },
  evidenceRequired: { type: Boolean, required: true }, commission: { type: String, enum: ["reverse_full", "retain_net"], required: true },
  insufficientFunds: { type: String, enum: ["block", "platform_advance", "platform_loss"], required: true },
  originalFees: { type: String, enum: ["verified_zero", "platform_covers", "split"], required: true },
  originalFeeSellerPercent: Number,
  refundFees: { type: String, enum: ["verified_zero", "contract_fixed"], required: true },
  refundFeeShares: Schema.Types.Mixed, refundFeeSchedule: Schema.Types.Mixed,
  capabilityReference: { type: String, required: true }, author: { type: String, required: true },
  seriesCapabilityReference: String, seriesRetryReference: String, seriesAllocation: { type: String, enum: ["proportional_paid"] },
  activatedBy: String, activatedAt: Date
}, { timestamps: true });
policySchema.index({ state: 1 }, { unique: true, partialFilterExpression: { state: "active" } });
export const RefundPolicy = mongoose.models.RefundPolicy || mongoose.model("RefundPolicy", policySchema);

export const refundStates = ["REQUESTED", "REVIEWING", "REJECTED", "APPROVED", "SUBMITTING", "PROCESSING",
  "UNKNOWN", "COMPLETED", "FAILED", "REVIEW"] as const;
export const reservedRefundStates = ["APPROVED", "SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW"];
const schema = new Schema({
  orderId: { type: String, required: true, unique: true }, sellerId: { type: String, required: true, index: true },
  clientId: String, depositId: { type: String, required: true, unique: true },
  policyId: { type: String, required: true }, policySnapshot: { type: Schema.Types.Mixed, required: true },
  series: { type: Boolean, default: false }, activeOperationId: String, completedAmount: String,
  state: { type: String, enum: refundStates, required: true }, reason: { type: String, required: true },
  evidence: String, reclamationId: String, amount: { type: String, required: true }, currency: { type: String, required: true },
  baseCurrency: { type: String, required: true }, sellerBase: { type: Number, required: true },
  platformBase: { type: Number, required: true }, estimatedRefundFee: { type: String, required: true },
  allocation: Schema.Types.Mixed,
  confirmedRefundFee: { type: String, default: null }, initialFeeRestitution: { type: String, default: "unknown" },
  requestedBy: String, approvedBy: String, gatewayId: String, nextCheckAt: Date,
  checkRequested: { type: Boolean, default: false }, reviewRequired: { type: Boolean, default: false },
  history: [{ state: String, actor: String, at: Date, reason: String }]
}, { timestamps: true });
schema.index({ state: 1, nextCheckAt: 1 });
export const FinancialRefund = mongoose.models.FinancialRefund || mongoose.model("FinancialRefund", schema);
