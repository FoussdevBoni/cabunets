import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "crypto";

export type DiagnosticPhase = "records" | "budgets" | "objects" | "reclamations" | "notifications" | "done";
export type DiagnosticCursor = { phase: DiagnosticPhase; after?: string };
const phases: DiagnosticPhase[] = ["records", "budgets", "objects", "reclamations", "notifications", "done"];

export function diagnosticTag(value: string, key: string): string {
  return createHmac("sha256", key).update(value).digest("hex").slice(0, 24);
}

export function sealDiagnosticCursor(cursor: DiagnosticCursor, key: string, scope: string): string {
  if (key.length < 32) throw new Error("Diagnostic key required");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(key).digest(), iv);
  cipher.setAAD(Buffer.from(scope));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(cursor), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

export function openDiagnosticCursor(value: string, key: string, scope: string): DiagnosticCursor {
  if (key.length < 32 || value.length > 4096) throw new Error("Invalid diagnostic cursor");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length < 29) throw new Error("Invalid diagnostic cursor");
  const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(key).digest(), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(scope));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const cursor = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
  if (!phases.includes(cursor.phase) || (cursor.after !== undefined && (typeof cursor.after !== "string" || cursor.after.length > 2048))) {
    throw new Error("Invalid diagnostic cursor");
  }
  return cursor;
}

export function classifyStoredReference(reference: string, storageOrigin?: string): string {
  if (reference.startsWith("cabunets-private:")) return "private-reference";
  try {
    const url = new URL(reference);
    if (url.origin === storageOrigin && url.pathname.startsWith("/storage/v1/object/public/uploads/")) return "supabase-public";
    if (url.pathname.startsWith("/uploads/")) return "local-public-candidate";
    return "external-or-unknown";
  } catch { return "invalid-or-relative"; }
}

export function classifyUploadObservation(state: string, object: "present" | "absent" | "unknown", links: number) {
  if (links > 1) return "shared";
  if (links === 1) return object === "absent" ? "linked-object-missing" : object === "unknown" ? "linked-object-unknown" : "linked";
  if (state === "uploading" || state === "unknown" || state === "reserved" || state === "pending") return "in-flight-or-uncertain";
  if (object === "unknown") return "unverifiable";
  if (object === "present") return "unlinked-review";
  return "absence-observed-review";
}

// A plan only. Each prerequisite must be independently verified by an operator.
export function privateMigrationPlan(input: {
  category: string; ownerVerified: boolean; sharedCommercial: boolean | null;
  sourceVerified: boolean; backupVerified: boolean; privateCopyVerified: boolean;
}) {
  if (!["supabase-public", "local-public-candidate"].includes(input.category)) return "manual-classification";
  if (!input.ownerVerified || !input.sourceVerified || !input.backupVerified) return "verify-before-copy";
  if (!input.privateCopyVerified) return "copy-and-verify-in-private-storage";
  if (input.sharedCommercial !== false) return "update-private-reference-preserve-public";
  return "update-private-reference-then-review-public-access";
}
