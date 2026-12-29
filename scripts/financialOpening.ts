import mongoose from "mongoose";
import { simulateFinancialOpening, approveFinancialOpening } from "../src/services/metier/financialOpeningService";

// Usage sur une copie isolée uniquement. Aucune lecture du fichier .env.
async function main() {
  const uri = process.env.FINANCIAL_ISOLATED_MONGODB_URI || "";
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/[A-Za-z0-9_]+_isolated$/.test(uri))
    throw new Error("Une URI MongoDB locale avec une base terminant par _isolated est requise.");
  const [mode = "simulate", hash, actor, confirmation] = process.argv.slice(2);
  if (mode !== "simulate" && mode !== "approve") throw new Error("Mode inconnu.");
  if (mode === "approve" && (!hash || !actor || confirmation !== "--confirm"))
    throw new Error("Validation explicite requise avec empreinte, responsable et --confirm.");
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
  try {
    const result = mode === "simulate" ? await simulateFinancialOpening() : await approveFinancialOpening(hash, actor);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally { await mongoose.disconnect(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
