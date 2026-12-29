import mongoose, { ClientSession } from "mongoose";
import { WithdrawalWalletLock } from "../../models/WithdrawalWalletLock";
import { availableForReservation } from "./withdrawalAccounting";

export async function withFinancialLocks<T>(owner: string, work: (session: ClientSession) => Promise<T>): Promise<T> {
  // Création hors transaction pour éviter les conflits d'upsert du premier accès.
  for (const lockId of new Set(["cabunet", owner])) {
    try {
      await WithdrawalWalletLock.updateOne({ _id: lockId }, { $setOnInsert: { version: 0 } }, { upsert: true });
    } catch (error: any) {
      if (error.code !== 11000) throw error;
    }
  }
  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      for (const lockId of new Set(["cabunet", owner])) {
        const lock = await WithdrawalWalletLock.updateOne({ _id: lockId }, { $inc: { version: 1 } }, { session });
        if (lock.matchedCount !== 1) throw new Error("Verrou de portefeuille absent.");
      }
      result = await work(session);
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
    return result;
  } finally { await session.endSession(); }
}

export async function withWithdrawalReservation<T>(owner: string,
  work: (session: ClientSession, balance: Awaited<ReturnType<typeof availableForReservation>>) => Promise<T>,
  excludeId?: string): Promise<T> {
  return withFinancialLocks(owner, async session => work(session, await availableForReservation(owner, session, excludeId)));
}
