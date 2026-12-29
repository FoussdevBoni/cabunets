import { createHmac } from "crypto";
import { Request, RequestHandler, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { jwtSecret } from "../utils/authSecrets";
import { verifyIndex } from "../operations/infrastructure";

type Counter = { _id: string; count: number; expiresAt: Date };
export type RateCounter = (key: string, expiresAt: Date, limit?: number) => Promise<number>;

// Fixed windows use a single atomic MongoDB update across API instances.
const incrementMongoCounter: RateCounter = async (key, expiresAt, limit = 100000) => {
  const db = mongoose.connection.db;
  if (!db || mongoose.connection.readyState !== 1) throw new Error("Rate store unavailable");
  const result = await db.collection<Counter>("operation_rate_limits").findOneAndUpdate(
    { _id: key }, [{ $set: {
      count: { $min: [{ $add: [{ $ifNull: ["$count", 0] }, 1] }, limit + 1] },
      expiresAt: { $ifNull: ["$expiresAt", expiresAt] },
    } }],
    { upsert: true, returnDocument: "after" },
  );
  if (!result) throw new Error("Rate store unavailable");
  return result.count;
};

export async function ensureRateLimitIndexes(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Rate store unavailable");
  const collection = db.collection("operation_rate_limits");
  if (process.env.NODE_ENV === "production") await verifyIndex(collection, { expiresAt: 1 }, { expireAfterSeconds: 0 });
  else await collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}

function configuredLimit(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100000) {
    throw new Error(`Invalid rate limit configuration: ${name}`);
  }
  return Number(value);
}

function rateIdentityKey(): string {
  const key = process.env.RATE_LIMIT_HMAC_KEY;
  if (key !== undefined && key.length < 32) throw new Error("Invalid rate identity key");
  return key ?? jwtSecret();
}

export function operationRateLimit(options: {
  operation: string;
  limitEnv: string;
  defaultLimit: number;
  windowMs: number;
  identity: (req: Request) => string;
  increment?: RateCounter;
  now?: () => number;
  global?: boolean;
}): RequestHandler {
  return async (req, res, next) => {
    const now = (options.now ?? Date.now)();
    const windowStart = Math.floor(now / options.windowMs) * options.windowMs;
    const end = windowStart + options.windowMs;
    try {
      const limit = configuredLimit(options.limitEnv, options.defaultLimit);
      // No IP, account address or token is stored in the counter.
      const digest = options.global ? "global" : createHmac("sha256", rateIdentityKey())
        .update(`${options.operation}\0${options.identity(req)}`).digest("hex");
      const count = await (options.increment ?? incrementMongoCounter)(
        `${options.operation}:${windowStart}:${digest}`, new Date(end + options.windowMs), limit,
      );
      if (count > limit) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil((end - now) / 1000))));
        return res.status(429).json({ message: "Trop de tentatives. Réessayez plus tard." });
      }
      next();
    } catch {
      // Sensitive operations fail closed while the shared counter is unavailable.
      res.setHeader("Retry-After", "5");
      return res.status(503).json({ message: "Service temporairement indisponible. Réessayez plus tard." });
    }
  };
}

export const ipIdentity = (req: Request) => req.ip ?? req.socket.remoteAddress ?? "unknown";
export const actorIdentity = (req: Request) => req.user?.userId ?? ipIdentity(req);
export const accountAndIpIdentity = (req: Request) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 254) : "";
  return `${ipIdentity(req)}\0${email}`;
};

const tenMinutes = 10 * 60 * 1000;
// Gate cardinality before constructing attacker-controlled per-IP/account keys.
export const authGlobalLimit = operationRateLimit({
  operation: "auth-global", limitEnv: "RATE_AUTH_GLOBAL", defaultLimit: 20000,
  windowMs: tenMinutes, identity: () => "", global: true,
});
export const anonymousOrderGlobalLimit = operationRateLimit({
  operation: "anonymous-order-global", limitEnv: "RATE_ANONYMOUS_ORDER_GLOBAL", defaultLimit: 10000,
  windowMs: tenMinutes, identity: () => "", global: true,
});
export const authIpLimit = operationRateLimit({
  operation: "auth-ip", limitEnv: "RATE_AUTH_IP", defaultLimit: 120, windowMs: tenMinutes, identity: ipIdentity,
});
export const authAccountLimit = operationRateLimit({
  operation: "auth-account-ip", limitEnv: "RATE_AUTH_ACCOUNT", defaultLimit: 12, windowMs: tenMinutes, identity: accountAndIpIdentity,
});
export const uploadLimit = operationRateLimit({
  operation: "upload", limitEnv: "RATE_UPLOAD", defaultLimit: 60, windowMs: tenMinutes, identity: actorIdentity,
});
export const emailLimit = operationRateLimit({
  operation: "email", limitEnv: "RATE_EMAIL", defaultLimit: 20, windowMs: tenMinutes, identity: actorIdentity,
});
export const privateReadLimit = operationRateLimit({
  operation: "private-read", limitEnv: "RATE_PRIVATE_READ", defaultLimit: 300, windowMs: tenMinutes, identity: actorIdentity,
});
export const initiationLimit = operationRateLimit({
  operation: "financial-initiation", limitEnv: "RATE_FINANCIAL_INITIATION", defaultLimit: 60, windowMs: tenMinutes, identity: actorIdentity,
});

// Bounds memory used by Multer in each API process, including slow uploads.
let activeUploads = 0;
const uploadWorkPending = new WeakSet<Request>();
const uploadReleases = new WeakMap<Request, () => void>();
export const uploadConcurrency: RequestHandler = (_req, res, next) => {
  const maximum = configuredLimit("UPLOAD_CONCURRENT_REQUESTS", 2);
  if (activeUploads >= maximum) {
    res.setHeader("Retry-After", "5");
    return res.status(503).json({ message: "Le service de fichiers est occupé. Réessayez plus tard." });
  }
  activeUploads++;
  let released = false;
  const release = () => {
    if (!released) { released = true; activeUploads--; }
  };
  uploadReleases.set(_req, release);
  res.once("finish", release);
  res.once("close", () => { if (!uploadWorkPending.has(_req)) release(); });
  next();
};

// A disconnected client must not free a slot while its provider call still runs.
export function uploadWork(handler: (req: Request, res: Response, next: NextFunction) => unknown): RequestHandler {
  return (req, res, next) => {
    uploadWorkPending.add(req);
    Promise.resolve().then(() => handler(req, res, next)).catch(next).finally(() => {
      uploadWorkPending.delete(req);
      uploadReleases.get(req)?.();
      uploadReleases.delete(req);
    });
  };
}
