import mongoose, { Schema } from "mongoose";

// Le document est écrit dans la même transaction que la réservation.
const schema = new Schema({ _id: { type: String, required: true }, version: { type: Number, default: 0 } });
export const WithdrawalWalletLock = mongoose.model("WithdrawalWalletLock", schema);
