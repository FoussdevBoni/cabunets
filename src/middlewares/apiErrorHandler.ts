import { randomUUID } from "crypto";
import { ErrorRequestHandler } from "express";

export const apiErrorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) return next(error);

  const requestId = randomUUID();
  res.setHeader("X-Request-ID", requestId);

  const details = error && typeof error === "object" ? error as { type?: string; name?: string } : {};
  const tooLarge = details.type === "entity.too.large";
  const malformedBody = details.type === "entity.parse.failed";
  const status = tooLarge ? 413 : malformedBody ? 400 : 500;
  const message = tooLarge
    ? "La requête dépasse la taille autorisée."
    : malformedBody
      ? "Le corps de la requête est invalide."
      : "Erreur serveur.";

  console.error("[api-error]", {
    requestId,
    method: req.method,
    status,
    errorType: ["TypeError", "SyntaxError", "ValidationError", "MongoServerError", "UnauthorizedError"].includes(details.name ?? "")
      ? details.name : "Error",
  });
  return res.status(status).json({ message });
};
