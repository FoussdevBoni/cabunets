import { isDeepStrictEqual } from "node:util";
import mongoose from "mongoose";
import { Router } from "express";
import { Server } from "node:http";

type IndexOptions = { name?: string; unique?: boolean | [true, string]; sparse?: boolean; expireAfterSeconds?: number; partialFilterExpression?: unknown };

// Verification only. Production index changes require a separate, reviewed migration.
export async function verifyIndex(collection: any, key: object, options: IndexOptions = {}) {
  const indexes = await collection.indexes();
  const found = indexes.some((index: any) =>
    isDeepStrictEqual(Object.entries(index.key), Object.entries(key)) &&
    (!options.name || index.name === options.name) &&
    Boolean(index.unique) === Boolean(options.unique) &&
    Boolean(index.sparse) === Boolean(options.sparse) &&
    index.expireAfterSeconds === options.expireAfterSeconds &&
    isDeepStrictEqual(index.partialFilterExpression, options.partialFilterExpression));
  if (!found) throw new Error("Required database index missing or incompatible.");
}

export async function verifyModelIndexes() {
  for (const name of mongoose.modelNames()) {
    const model = mongoose.model(name);
    for (const [key, options] of model.schema.indexes()) {
      await verifyIndex(model.collection, key, options);
    }
  }
}

export async function databaseReady() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) return false;
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1, maxTimeMS: 2000 });
    return Boolean(hello.setName && hello.isWritablePrimary && hello.logicalSessionTimeoutMinutes != null);
  } catch { return false; }
}

export function healthRoutes() {
  const router = Router();
  router.get("/live", (_req, res) => { res.setHeader("Cache-Control", "no-store"); res.json({ status: "alive" }); });
  router.get("/ready", async (_req, res) => {
    const ready = await databaseReady();
    res.setHeader("Cache-Control", "no-store");
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable" });
  });
  return router;
}

export function assertFinancialInitiationsEnabled() {
  if (process.env.FINANCIAL_RECOVERY_MODE !== undefined && !["0", "1"].includes(process.env.FINANCIAL_RECOVERY_MODE)) {
    throw Object.assign(new Error("Mode de reprise invalide."), { statusCode: 503 });
  }
  if (process.env.FINANCIAL_RECOVERY_MODE === "1") {
    throw Object.assign(new Error("Initiations financières suspendues pour reprise."), { statusCode: 503 });
  }
}

export function validateStartupConfiguration(kind: "cabunets" | "cabupay") {
  const fail = (name: string): never => { throw new Error("Configuration invalide : " + name); };
  if (!/^mongodb(?:\+srv)?:\/\//.test(process.env.MONGO_URI || "")) fail("MONGO_URI");
  if (process.env.FINANCIAL_RECOVERY_MODE !== undefined && !["0", "1"].includes(process.env.FINANCIAL_RECOVERY_MODE))
    fail("FINANCIAL_RECOVERY_MODE");
  if (process.env.NODE_ENV !== "production") return;
  if (kind === "cabunets") {
    if ((process.env.JWT_SECRET || "").length < 32) fail("JWT_SECRET");
    if (!process.env.CORS_ALLOWED_ORIGINS?.trim()) fail("CORS_ALLOWED_ORIGINS");
    for (const origin of process.env.CORS_ALLOWED_ORIGINS!.split(",")) {
      try { if (new URL(origin.trim()).protocol !== "https:") fail("CORS_ALLOWED_ORIGINS"); }
      catch { fail("CORS_ALLOWED_ORIGINS"); }
    }
    try { if (new URL(process.env.SUPABASE_URL || "").protocol !== "https:") fail("SUPABASE_URL"); }
    catch { fail("SUPABASE_URL"); }
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) fail("SUPABASE_SERVICE_ROLE_KEY");
  }
}

type Stop = () => Promise<void>;
const stops = new Set<Stop>();
export function registerStop(stop: Stop) { stops.add(stop); }

// Stop scheduling first, then wait for the current operation to settle.
export function managedTask(task: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  let stopped = false;
  const run = () => {
    if (stopped || pending) return pending;
    pending = Promise.resolve().then(task).catch(() => {
      console.warn("[worker] Task unavailable.");
    }).finally(() => { pending = undefined; });
    return pending;
  };
  const stop: Stop = async () => {
    stopped = true;
    await pending;
    stops.delete(stop);
  };
  stops.add(stop);
  return { run, stop };
}

export function managedInterval(task: () => Promise<void>, intervalMs: number, immediate = false) {
  const worker = managedTask(task);
  const timer = setInterval(() => { void worker.run(); }, intervalMs);
  timer.unref();
  const stop = async () => { clearInterval(timer); await worker.stop(); stops.delete(registeredStop); };
  // stopWorkers must also release the timer.
  const registeredStop: Stop = stop;
  stops.add(registeredStop);
  if (immediate) void worker.run();
  return { stop: registeredStop };
}

export async function stopWorkers() {
  await Promise.all(Array.from(stops, stop => stop()));
}

export function installShutdown(server: Server) {
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const watchdog = setTimeout(() => {
      console.error("[shutdown] Drain incomplete; manual intervention required.");
      process.exitCode = 1;
    }, 30000);
    watchdog.unref();
    try {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeIdleConnections?.();
      await Promise.all([closed, stopWorkers()]);
      await mongoose.disconnect();
    } catch {
      console.error("[shutdown] Drain failed; manual intervention required.");
      process.exitCode = 1;
    } finally { clearTimeout(watchdog); }
  };
  process.once("SIGTERM", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });
}
