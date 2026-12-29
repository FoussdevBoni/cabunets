import express, { Application } from "express";
import dotenv from "dotenv";
import mongoose from "mongoose";
import cors from "cors";

import fileRoutes from "./routes/utilitaires/fileRoutes";
import emailRoutes from "./routes/utilitaires/emailRoutes";
import routes from "./routes";
import { registerAllJobs } from "./jobs";
import { createCorsOptions } from "./middlewares/corsPolicy";
import { apiErrorHandler } from "./middlewares/apiErrorHandler";
import { ensureRateLimitIndexes } from "./middlewares/operationRateLimit";
import { startCabupayInboxWorker } from "./services/metier/cabupayInbox";
import { startFeeInboxWorker } from "./services/metier/cabupayFeeEvidence";
import { startWithdrawalWorker } from "./services/metier/withdrawalWorker";
import { FinancialRefund, RefundPolicy } from "./models/FinancialRefund";
import { startRefundReviewWorker } from "./services/metier/financialRefundService";
import { startSeriesRefundWorker } from "./services/metier/refundSeriesService";
import { RefundOperation } from "./models/RefundOperation";
import { databaseReady, healthRoutes, installShutdown, verifyModelIndexes, validateStartupConfiguration } from "./operations/infrastructure";

// Charger variables d'environnement
dotenv.config();

// Créer app Express
const app: Application = express();
const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");
app.use("/health", healthRoutes());
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

// CORS autorise seulement les origines explicites de l'environnement.
const corsOptions = createCorsOptions();
if (process.env.NODE_ENV === "production" && !process.env.CORS_ALLOWED_ORIGINS?.trim()) {
  console.error("CORS_ALLOWED_ORIGINS n'est pas configuré : les accès navigateur cross-origin resteront bloqués.");
}
app.use(cors(corsOptions));

app.use("/api/auth", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

/* =====================================================
   🔹 BODY PARSERS
   (Express 4.16+ inclut body-parser nativement)
===================================================== */
app.use(express.json({
  limit: "1mb",
  verify: (req, _res, body) => {
    if (/^\/api\/(payments\/cabupay-callback|retraits\/cabupay-callback|refunds\/cabupay-callback)(?:\?|$)/.test(req.url || "")) {
      (req as typeof req & { rawCabupayBody?: Buffer }).rawCabupayBody = Buffer.from(body);
    }
  },
}));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

/* =====================================================
   🔹 ROUTES
===================================================== */
app.use("/api", routes);
app.use("/api/files", fileRoutes);
app.use("/api/email", emailRoutes);
app.use(apiErrorHandler);

/* =====================================================
   🔹 MONGODB + CRON JOBS + SERVER
===================================================== */
const production = process.env.NODE_ENV === "production";
validateStartupConfiguration("cabunets");
mongoose
  .connect(process.env.MONGO_URI!, { autoIndex: !production, autoCreate: !production, serverSelectionTimeoutMS: 5000 })
  .then(async () => {
    if (!await databaseReady()) throw new Error("Replica set MongoDB requis.");
    if (production) await verifyModelIndexes();
    await ensureRateLimitIndexes();
    console.log("✅ Connected to MongoDB");

    // Enregistrer les cron jobs APRÈS la connexion DB
    if (!production) {
      await FinancialRefund.createIndexes();
      await RefundPolicy.createIndexes();
      await RefundOperation.createIndexes();
    }
    registerAllJobs();
    startCabupayInboxWorker();
    startFeeInboxWorker();
    startWithdrawalWorker();
    startRefundReviewWorker();
    startSeriesRefundWorker();

    // Démarrer le serveur APRÈS la connexion DB
    const server = app.listen(PORT, () => {
      console.log(`🚀 Serveur démarré sur le port ${PORT}`);
    });
    installShutdown(server);
  })
  .catch((error) => {
    console.error("Échec de démarrage MongoDB ou des protections:", error instanceof Error ? error.name : "Error");
    process.exit(1);
  });

export default app;
