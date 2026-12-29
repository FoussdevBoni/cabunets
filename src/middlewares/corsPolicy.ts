import { CorsOptions } from "cors";

export function parseAllowedOrigins(value?: string): Set<string> {
  const origins = new Set<string>();
  for (const candidate of (value ?? "").split(",").map(item => item.trim()).filter(Boolean)) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error("CORS_ALLOWED_ORIGINS doit contenir uniquement des origines HTTP(S) valides.");
    }

    if (!(["http:", "https:"].includes(parsed.protocol)) || parsed.origin !== candidate) {
      throw new Error("CORS_ALLOWED_ORIGINS doit contenir des origines sans chemin, identifiants, query ou fragment.");
    }
    origins.add(parsed.origin);
  }
  return origins;
}

export function createCorsOptions(value = process.env.CORS_ALLOWED_ORIGINS): CorsOptions {
  const allowedOrigins = parseAllowedOrigins(value);
  return {
    origin(origin, callback) {
      // Les appels serveur-à-serveur sans en-tête Origin ne dépendent pas de CORS.
      callback(null, origin === undefined || allowedOrigins.has(origin));
    },
    maxAge: 600,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Order-Tracking-Key", "X-Request-ID"],
    exposedHeaders: ["Retry-After", "X-Request-ID"],
  };
}
