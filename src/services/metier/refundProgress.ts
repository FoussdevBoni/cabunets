import { decimal, units } from "./financialFeeEngine";

// Projection de lecture. Les montants engagés excluent les opérations déjà confirmées.
export function refundProgress(record: any, operations: any[] = []) {
  const paid = units(String(record.amount), 2);
  let completed = 0n, committed = 0n;
  if (record.series) {
    for (const op of operations) {
      const amount = units(String(op.amount), 2);
      if (op.state === "COMPLETED" && op.verifiedFinal) completed += amount;
      else if (op.active) committed += amount;
    }
  } else if (record.state === "COMPLETED") completed = paid;
  else if (["APPROVED", "SUBMITTING", "PROCESSING", "UNKNOWN", "REVIEW"].includes(record.state)) committed = paid;
  if (completed + committed > paid) throw new Error("Montants de remboursement incohérents.");
  return { paid: decimal(paid, 2), completed: decimal(completed, 2), committed: decimal(committed, 2),
    remaining: decimal(paid - completed - committed, 2),
    status: completed === paid ? "full" : completed > 0n ? "partial" : "none" };
}
