// models/Order.ts
import mongoose, { Schema, Document } from "mongoose";

export interface IOrder {
  financialFeeSnapshot?: import("../services/metier/financialFeeEngine").FeeQuote;
  _id: mongoose.Types.ObjectId;
  paymentConfirmedAt?: Date;
  commercialSnapshot?: { rate: number; commission: number; sellerNet: number; currency: string };
  settlementSnapshot?: { saleAmount: number; currency: string; rate: number; baseCurrency: string; baseAmount: number; baseCommission: number; baseSellerNet: number };
  checkoutKey?: string;
  checkoutFingerprint?: string;
  paymentInitiationState?: "starting" | "accepted" | "unknown";
  phoneNumber: string;
  paymentPhone?: string;
  contactPhone?: string;
  units: number;
  price: number;
  currency: "XOF" | "FCFA" | "CDF" | "USD";
  network: string;
  correspondent?: string;
  offerId: string;
  vendeurId: string;
  vendeurName: string;
  vendeurPhone: string;
  clientId: string;
  depositId?: string;
  providerTransactionId?: string;
  failureReason?: string;
  failureCode?: string;
  status: "PENDING" | "COMPLETED" | "FAILED" | "DELIVERED" | "CANCELLED" | "REFUNDED";
  reversalReason?: string;
  reversedAt?: Date;
  reversalReference?: string;
  refundFinancialStatus?: "PARTIAL" | "FULL";
  refundSeriesActive?: boolean;
  affiliateVersion: number;
  affiliateSyncedAt?: Date;
  depositExistence?: 'FOUND' | 'NOT_FOUND';
  depositPaymentStatus?: string;
  
  whatsappSent?: boolean;
  whatsappSentAt?: Date;
  whatsappSentMode: "auto" | "manuel"
  whatsappProcessing?: boolean;
  whatsappProcessingAt?: Date;
  whatsappProcessingStuckAt?: Date;
  
  deliveredAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const OrderSchema = new Schema<IOrder>(
  {
    financialFeeSnapshot: { type: Schema.Types.Mixed, default: undefined, immutable: true },
    paymentConfirmedAt: { type: Date },
    commercialSnapshot: {
      type: new Schema({ rate: { type: Number, required: true }, commission: { type: Number, required: true },
        sellerNet: { type: Number, required: true }, currency: { type: String, required: true } }, { _id: false }),
      default: undefined, immutable: true
    },
    settlementSnapshot: {
      type: new Schema({ saleAmount: { type: Number, required: true }, currency: { type: String, required: true },
        rate: { type: Number, required: true }, baseCurrency: { type: String, required: true },
        baseAmount: { type: Number, required: true }, baseCommission: { type: Number, required: true },
        baseSellerNet: { type: Number, required: true } }, { _id: false }),
      default: undefined
    },
    checkoutKey: { type: String, unique: true, sparse: true, select: false },
    checkoutFingerprint: { type: String, select: false },
    paymentInitiationState: { type: String, enum: ["starting", "accepted", "unknown"] },
    phoneNumber: { type: String, required: true },
    paymentPhone: { type: String, required: false },
    contactPhone: { type: String, required: false },
    units: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true },
    currency: {
      type: String,
      required: true,
      enum: ["XOF", "FCFA", "CDF", "USD"],
      default: "CDF"
    },
    network: { type: String, required: true },
    correspondent: { type: String, required: false },
    offerId: { type: String, required: true },
    vendeurId: { type: String, required: true },
    clientId: { type: String, required: false },
    vendeurName: { type: String, required: true },
    vendeurPhone: { type: String, required: false },
    depositId: { type: String, required: false },
    providerTransactionId: { type: String, required: false },
    failureReason: { type: String, required: false },
    failureCode: { type: String, required: false },
    affiliateSyncedAt: Date,
    affiliateVersion: { type: Number, default: 0 },
    reversalReason: String,
    reversedAt: Date,
    reversalReference: String,
    refundFinancialStatus: { type: String, enum: ["PARTIAL", "FULL"] },
    refundSeriesActive: { type: Boolean, default: false },
    status: {
      type: String,
      required: true,
      default: "PENDING",
      enum: ["PENDING", "COMPLETED", "FAILED", "DELIVERED", "CANCELLED", "REFUNDED"]
    },
    depositExistence: {
      type: String,
      enum: ['FOUND', 'NOT_FOUND'],
    },
    depositPaymentStatus: { type: String },
    
    whatsappSent: { 
      type: Boolean, 
      default: false 
    },
     whatsappSentMode: {
      type: String,
      required: false,
      default: "auto",
      enum: ["manuel", "auto"]
    },
    whatsappSentAt: { 
      type: Date 
    },
    whatsappProcessing: { 
      type: Boolean, 
      default: false 
    },
    whatsappProcessingAt: { 
      type: Date 
    },
    whatsappProcessingStuckAt: { 
      type: Date 
    },
    
    deliveredAt: { 
      type: Date 
    },
  },
  { 
    timestamps: true,
    optimisticConcurrency: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
  }
);

// Virtual pour la référence - NON STOCKÉ EN BASE
OrderSchema.virtual('reference').get(function() {
  return `ORD-${this._id.toString().slice(-8).toUpperCase()}`;
});

OrderSchema.index({ status: 1, whatsappSent: 1, whatsappProcessing: 1 });
OrderSchema.index({ whatsappProcessing: 1, whatsappProcessingAt: 1 });
OrderSchema.index({ depositId: 1 });
OrderSchema.index({ vendeurId: 1, status: 1 });

export const Order = mongoose.model<IOrder>("Order", OrderSchema);
