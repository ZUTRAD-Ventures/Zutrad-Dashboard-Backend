// ── Transport and response protection (NFSR-REP-003) ────────────────────────
// Plain Express middleware, no extra packages.

const isTrue = (v) => String(v ?? "").trim().toLowerCase() === "true";
const isFalse = (v) => String(v ?? "").trim().toLowerCase() === "false";

// HTTPS is required in production unless REQUIRE_HTTPS=false is set on purpose
// (for example while testing on http://localhost).
export const httpsRequired = (env = process.env) =>
  isTrue(env.REQUIRE_HTTPS) || (env.NODE_ENV === "production" && !isFalse(env.REQUIRE_HTTPS));

// Refuses plain-HTTP API calls (so a token or report never travels in clear
// text) and tells browsers to keep using HTTPS. `req.secure` is only correct
// behind a TLS-terminating proxy when `trust proxy` is set (TRUST_PROXY).
export const requireHttps = (enabled) => (req, res, next) => {
  if (!enabled) return next();
  if (!req.secure) {
    return res.status(403).json({ message: "HTTPS is required.", code: "HTTPS_REQUIRED" });
  }
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
};

// Headers that stop browsers guessing content types, framing the API, leaking
// URLs, or caching report data and attachments in shared caches.
export const securityHeaders = (req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  next();
};

// CORS_ORIGINS="https://app.example.com,https://admin.example.com" limits which
// websites may call the API from a browser. When it is not set the API stays
// open (development), and production start-up logs a warning.
export const corsOptions = (env = process.env) => {
  const origins = String(env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
  return {
    origin: origins.length ? origins : true,
    exposedHeaders: ["Content-Disposition"],
  };
};

// TRUST_PROXY=1 (one proxy in front), "true", or a number. Empty = do not trust.
export const trustProxySetting = (env = process.env) => {
  const raw = String(env.TRUST_PROXY ?? "").trim();
  if (!raw) return false;
  if (isTrue(raw)) return true;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : false;
};
