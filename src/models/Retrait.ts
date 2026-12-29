// models/Retrait.ts
import mongoose, { Schema, Document } from "mongoose";

export interface IRetrait {
    financialFeeSnapshot?: import("../services/metier/financialFeeEngine").FeeQuote & { platformFeeBase: number };
  _id: mongoose.Types.ObjectId;
    reconciliation?: {
        attempts?: number; lastCheckedAt?: Date; lastCheckResult?: string;
        reviewRequired?: boolean; reviewReason?: string; lastNotificationStatus?: string;
        leaseUntil?: Date; leaseToken?: string;
        nextCheckAt?: Date; firstUncertainAt?: Date; lastVerifiedAt?: Date; gatewayStatus?: string;
        history?: { at: Date; result: string }[];
    };
    businessNotification?: { state: "pending" | "sending" | "accepted" | "review"; leaseUntil?: Date; attempts?: number; nextAt?: Date; reason?: string };
    requestKeyHash?: string;
    requestFingerprint?: string;
    financialSnapshot?: { amount: number; currency: string; baseCurrency: string; rate: number; baseAmount: number; recordedAt: Date };
    vendeurId?: mongoose.Types.ObjectId;
    vendeur?: mongoose.Types.ObjectId;
    type: 'cabunet' | 'vendeur';

    amount: number;
    soldeWalletAvant?: number;
    soldeWalletAuMomentDemande?: number;
    soldeWalletApresPrevu?: number;
    soldeWalletApres?: number;
    walletDisponible?: number;
    payoutId?: string;
    providerTransactionId?: string;
    payoutInitiationState?: "starting" | "accepted" | "unknown";
    payoutInitiationAt?: Date;
    correspondent?: string;
    currency: "CDF" | "USD";
    methodPayment: {
        type: "Momo" | "Bank";
        number: string;
        intitule: string;
    };
    rejectReason?: string;
    status: "PENDING" | "COMPLETED" | "REJECTED" | 'ACCEPTED' | 'DUPLICATE_IGNORED';
    validatedAt?: Date;
    rejectedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const RetraitSchema = new Schema<IRetrait>(
    {
        financialFeeSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
        reconciliation: {
            type: new Schema({ attempts: Number, lastCheckedAt: Date, lastCheckResult: String,
                reviewRequired: Boolean, reviewReason: String, lastNotificationStatus: String,
                leaseUntil: Date, nextCheckAt: Date, firstUncertainAt: Date, lastVerifiedAt: Date, gatewayStatus: String,
                history: { type: [new Schema({ at: Date, result: String }, { _id: false })], default: undefined },
                leaseToken: { type: String, select: false } }, { _id: false }),
            default: undefined,
        },
        businessNotification: {
            type: new Schema({ state: String, leaseUntil: Date, attempts: Number, nextAt: Date, reason: String }, { _id: false }),
            default: undefined,
        },
        requestKeyHash: { type: String, unique: true, sparse: true, select: false },
        requestFingerprint: { type: String, select: false },
        financialSnapshot: {
            type: new Schema({ amount: { type: Number, required: true }, currency: { type: String, required: true },
                baseCurrency: { type: String, required: true }, rate: { type: Number, required: true },
                baseAmount: { type: Number, required: true }, recordedAt: { type: Date, required: true } }, { _id: false }),
            default: undefined
        },
        vendeurId: {
            type: Schema.Types.ObjectId,
            ref: "Vendeur",
            required: false,
            index: true,
        },
        vendeur: {
            type: Schema.Types.ObjectId,
            ref: "User",
            required: false,
            index: true,
        },
        type: {
            type: String,
            enum: ["cabunet", "vendeur"],
            required: true,
            default: "vendeur",
            index: true,
        },
        soldeWalletAuMomentDemande: {
            type: Number,
            required: false,
        },
        soldeWalletApresPrevu: {
            type: Number,
            required: false,
        },
        soldeWalletAvant: {
            type: Number,
            required: false,
        },
        amount: {
            type: Number,
            required: true,
        },
        soldeWalletApres: {
            type: Number,
            required: false,
        },
        walletDisponible: {
            type: Number,
            required: false,
        },
        payoutId: {
            type: String,
            required: false,
        },
        providerTransactionId: {
            type: String,
            required: false,
        },
        payoutInitiationState: {
            type: String,
            enum: ["starting", "accepted", "unknown"],
            required: false,
        },
        payoutInitiationAt: {
            type: Date,
            required: false,
        },
        correspondent: {
            type: String,
            required: false,
        },
        currency: {
            type: String,
            required: true,
            enum: ["CDF", "USD"],
            default: "CDF",
        },
        methodPayment: {
            type: {
                type: String,
                enum: ["Momo", "Bank"],
                required: true,
            },
            number: {
                type: String,
                required: true,
            },
            intitule: {
                type: String,
                required: true,
            },
        },
        rejectReason: {
            type: String,
        },
        status: {
            type: String,
            enum: ["PENDING", "ACCEPTED", "COMPLETED", "REJECTED", "DUPLICATE_IGNORED"],
            default: "PENDING",
            required: true,
        },
        // ✅ Nouveaux champs de date
        validatedAt: {
            type: Date,
            required: false,
        },
        rejectedAt: {
            type: Date,
            required: false,
        },
    },
    {
        timestamps: true,
    }
);
RetraitSchema.index({ "reconciliation.nextCheckAt": 1, status: 1 });
RetraitSchema.index({ "businessNotification.state": 1, "businessNotification.nextAt": 1 });
RetraitSchema.set("toJSON", { transform(_document, result) {
    delete result.requestKeyHash;
    delete result.requestFingerprint;
    return result;
} });

export default mongoose.model<IRetrait>("Retrait", RetraitSchema);
