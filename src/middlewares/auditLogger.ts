// middlewares/auditLogger.ts
import { Request, Response, NextFunction } from "express";
import { AuditLog } from "../models/AuditLog";

const SENSITIVE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const auditLogger = (req: Request, res: Response, next: NextFunction) => {
  if (!SENSITIVE_METHODS.has(req.method)) return next();
  const path = req.originalUrl.split("?")[0];
  const action = `${req.method} ${path}`;

  res.on("finish", async () => {
    // On logue seulement si c'est un admin, OU si impersonation en cours
    const isAdminAction = req.user?.role === "admin" || !!req.user?.impersonatedBy;
    if (!isAdminAction) return;

    try {
      await AuditLog.create({
        actorId: req.user!.impersonatedBy?.adminId ?? req.user!.userId,
        impersonatedUserId: req.user!.impersonatedBy ? req.user!.userId : undefined,
        action,
        method: req.method,
        path,
        ip: req.ip,
        userAgent: req.get("user-agent"),
        // Request bodies can contain financial destinations, OTPs and private files.
        status: res.statusCode,
      });
    } catch {
      console.error("Écriture du journal d’audit indisponible.");
    }
  });

  next();
};
