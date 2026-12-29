import { randomUUID } from "crypto";
import mongoose from "mongoose";

export type UploadTarget = { bucket: string; path: string };
type Budget = { _id: string; bytes: number; holds?: Record<string, number> };
type UploadRecord = {
  _id: string; ownerId: string; bytes: number;
  state: "pending" | "reserved" | "uploading" | "uploaded" | "unknown" | "not_started" | "rejected";
  createdAt: Date; updatedAt?: Date; reference?: string; target?: UploadTarget;
};

export class UploadBudgetExceeded extends Error {}
// Only use when no request capable of storing the object was sent.
export class UploadNotStarted extends Error {}

function maximumBytes(): number {
  const value = process.env.UPLOAD_TRACKED_BYTES_PER_USER ?? String(100 * 1024 * 1024);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1024 || Number(value) > 1024 ** 4) {
    throw new Error("Invalid upload budget configuration");
  }
  return Number(value);
}

// The hold and byte counter change in the same document. An interrupted write
// never authorizes a refund. Legacy bytes remain in the counter for review.
export async function trackedUpload(
  ownerId: string, bytes: number, upload: (id: string) => Promise<string>,
  prepareTarget?: (id: string) => UploadTarget,
): Promise<string> {
  const db = mongoose.connection.db;
  if (!db || !Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("Upload accounting unavailable");
  const cap = maximumBytes();
  if (bytes > cap) throw new UploadBudgetExceeded();
  const budgets = db.collection<Budget>("upload_budgets");
  const records = db.collection<UploadRecord>("upload_records");
  const id = randomUUID();
  const hold = "holds." + id;
  const target = prepareTarget?.(id);
  try {
    await budgets.updateOne({ _id: ownerId }, { $setOnInsert: { bytes: 0 } }, { upsert: true });
  } catch (error: unknown) {
    if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
  }
  const reserved = await budgets.findOneAndUpdate(
    { _id: ownerId, bytes: { $lte: cap - bytes }, [hold]: { $exists: false },
      $expr: { $lt: [{ $size: { $objectToArray: { $ifNull: ["$holds", {}] } } }, 256] } },
    { $inc: { bytes }, $set: { [hold]: bytes } }, { returnDocument: "after" },
  );
  if (!reserved) throw new UploadBudgetExceeded();
  let inserted = false;
  try {
    await records.insertOne({ _id: id, ownerId, bytes, state: "reserved", createdAt: new Date(), ...(target ? { target } : {}) });
    inserted = true;
    await records.updateOne({ _id: id }, { $set: { state: "uploading", updatedAt: new Date() } });
  } catch (error) {
    // No provider call has been made at this point, even if a DB reply was lost.
    await budgets.updateOne({ _id: ownerId, [hold]: bytes }, { $inc: { bytes: -bytes }, $unset: { [hold]: "" } }).catch(() => undefined);
    if (inserted) await records.updateOne({ _id: id, ownerId }, { $set: { state: "not_started", updatedAt: new Date() } }).catch(() => undefined);
    throw error;
  }
  let reference: string;
  try {
    reference = await upload(id);
  } catch (error) {
    if (error instanceof UploadNotStarted) {
      // Conditional release is idempotent even if its response is lost.
      await budgets.updateOne({ _id: ownerId, [hold]: bytes }, { $inc: { bytes: -bytes }, $unset: { [hold]: "" } });
      await records.updateOne({ _id: id }, { $set: { state: "not_started", updatedAt: new Date() } });
    } else {
      await records.updateOne({ _id: id }, { $set: { state: "unknown", updatedAt: new Date() } }).catch(() => undefined);
    }
    throw error;
  }
  await records.updateOne({ _id: id }, { $set: { state: "uploaded", reference, updatedAt: new Date() } });
  // Confirmed bytes stay charged. A failed settlement leaves a safe hold.
  await budgets.updateOne({ _id: ownerId, [hold]: bytes }, { $unset: { [hold]: "" } }).catch(() => undefined);
  return reference;
}
