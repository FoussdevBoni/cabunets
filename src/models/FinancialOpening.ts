import mongoose, { Schema } from "mongoose";

// Une ligne remplace le calcul d'une seule vente historique. Les retraits
// restent évalués par leur propre flux et ne sont jamais copiés en crédit.
const openingSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, required: true, unique: true, immutable: true },
  vendeurId: { type: String, required: true, immutable: true },
  currency: { type: String, required: true, immutable: true },
  commission: { type: Number, required: true, immutable: true },
  sellerNet: { type: Number, required: true, immutable: true },
  baseCurrency: { type: String, required: true, immutable: true },
  baseAmount: { type: Number, required: true, immutable: true },
  baseCommission: { type: Number, required: true, immutable: true },
  baseSellerNet: { type: Number, required: true, immutable: true },
  approvalHash: { type: String, required: true, immutable: true },
  approvedBy: { type: String, required: true, immutable: true },
  approvedAt: { type: Date, required: true, immutable: true },
  historicalDecisionId: { type: String, immutable: true },
  historicalClassification: { type: String, immutable: true },
  historicalRate: { type: Number, immutable: true },
  referenceDate: { type: Date, immutable: true },
  historicalVersion: { type: String, immutable: true },
  evidenceHash: { type: String, immutable: true }
}, { timestamps: true });

const batchSchema = new Schema({
  hash: { type: String, required: true, unique: true, immutable: true },
  approvedBy: { type: String, required: true, immutable: true },
  approvedAt: { type: Date, required: true, immutable: true },
  count: { type: Number, required: true, immutable: true }
});

export const FinancialOpening = mongoose.model("FinancialOpening", openingSchema);
export const FinancialOpeningBatch = mongoose.model("FinancialOpeningBatch", batchSchema);
