import mongoose, { Schema } from "mongoose";
import type { PaymentShares, WithdrawalShares } from "../services/metier/transactionFees";

export interface FeeDraft { payment?: PaymentShares; withdrawal?: WithdrawalShares }
export interface FeeRevision {
  _id: number;
  values: FeeDraft;
  previous: FeeDraft;
  changedBy: string;
  changedAt: Date;
  state: "draft";
}

const payment = new Schema({ client: Number, seller: Number, platform: Number }, { _id: false });
const withdrawal = new Schema({ seller: Number, platform: Number }, { _id: false });
const draft = new Schema({ payment: { type: payment, default: undefined },
  withdrawal: { type: withdrawal, default: undefined } }, { _id: false });
const revision = new Schema<FeeRevision>({
  _id: { type: Number, required: true },
  values: { type: draft, required: true }, previous: { type: draft, required: true },
  changedBy: { type: String, required: true }, changedAt: { type: Date, required: true },
  state: { type: String, enum: ["draft"], required: true, default: "draft" },
}, { versionKey: false });

// Each revision has a unique MongoDB _id and is inserted once.
export const TransactionFeeRevision = mongoose.model<FeeRevision>("TransactionFeeRevision", revision);
