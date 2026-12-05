import jwt from "jsonwebtoken";
import User from "../models/User.js";

const extractToken = (req) => {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const trimmed = authHeader.trim();
    if (trimmed.startsWith("Bearer ")) return trimmed.slice(7).trim();
    if (trimmed) return trimmed;
  }

  const altHeaders = [req.headers["x-access-token"], req.headers["x-auth-token"], req.headers.token];
  for (const value of altHeaders) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  // The token is deliberately NOT read from the query string (?token=...): URLs
  // are written to server and proxy logs and to browser history, which would
  // put a session credential in the logs (NFSR-REP-003). Use a header.
  return null;
};

// ── verifyToken ─────────────────────────────────────────────────────
// Confirms the request carries a valid JWT and attaches the decoded
// user id + role onto req for downstream handlers to use.
// It also checks the account is still allowed in, on EVERY request (one small
// lookup), so deactivating someone takes effect straight away in every module
// and not only at their next login: a deactivated account gets 403 with
// code ACCOUNT_DEACTIVATED, a deleted one gets 401.
export const ACCOUNT_DEACTIVATED = "ACCOUNT_DEACTIVATED";
export const DEACTIVATED_MESSAGE = "This account has been deactivated. Please contact an administrator.";

export const verifyToken = async (req, res, next) => {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ message: "No token provided." });

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }

  let account;
  try {
    account = await User.findById(payload.id).select("isActive role permissions").lean();
    if (!account) return res.status(401).json({ message: "This account no longer exists." });
    if (account.isActive === false) {
      return res.status(403).json({ message: DEACTIVATED_MESSAGE, code: ACCOUNT_DEACTIVATED });
    }
  } catch (err) {
    console.error("[verifyToken]", err);
    return res.status(500).json({ message: "Server error." });
  }

  // Use the CURRENT role and permissions from the database, not the ones baked
  // into the token at login, so a change by an admin takes effect immediately
  // instead of only after the user logs out and back in.
  req.userId = payload.id;
  req.userRole = account.role ?? payload.role;
  req.userPermissions = Array.isArray(account.permissions)
    ? account.permissions
    : Array.isArray(payload.permissions) ? payload.permissions : [];
  next();
};

// ── requirePermission ───────────────────────────────────────────────
// Run AFTER verifyToken. Allows superadmins by default and checks a
// user's explicit permissions list for other roles.
export const requirePermission = (permission) => (req, res, next) => {
  if (req.userRole === "superadmin") return next();

  if (req.userRole === "administrator") {
    const hasPermission = req.userPermissions?.includes(permission);
    if (!hasPermission) {
      return res.status(403).json({ message: "Access denied." });
    }
    return next();
  }

  const hasPermission = req.userPermissions?.includes(permission);
  if (!hasPermission) {
    return res.status(403).json({ message: "Access denied." });
  }

  next();
};

// ── requireAnyPermission ─────────────────────────────────────────────
// Allows access when the authenticated user has any of the listed
// permissions, or is a superadmin.
export const requireAnyPermission = (permissions) => (req, res, next) => {
  if (req.userRole === "superadmin") return next();

  const list = Array.isArray(permissions) ? permissions : [permissions];
  const hasAny = list.some((permission) => req.userPermissions?.includes(permission));
  if (!hasAny) {
    return res.status(403).json({ message: "Access denied." });
  }

  next();
};

// ── requireAdmin ────────────────────────────────────────────────────
// Run AFTER verifyToken. Blocks anyone who isn't "administrator" or
// "superadmin" -these are the actual role strings used across the
// app (see ROLES in useSignup.js and the role checks in the admin
// page hooks). Use this on routes that manage other users (approving
// signups, rejecting requests, viewing pending lists, etc).
export const requireAdmin = (req, res, next) => {
  if (req.userRole !== "administrator" && req.userRole !== "superadmin") {
    return res.status(403).json({ message: "Admin access required." });
  }
  next();
};

// ── requireSuperAdmin ───────────────────────────────────────────────
// Run AFTER verifyToken. Stricter than requireAdmin -only lets
// superadmin through. Useful for actions like changing roles or
// deleting other admins.
export const requireSuperAdmin = (req, res, next) => {
  if (req.userRole !== "superadmin") {
    return res.status(403).json({ message: "Superadmin access required." });
  }
  next();
};

// ── loadActiveUser ──────────────────────────────────────────────────
// Run AFTER verifyToken. Re-reads the signed-in user from the database so
// routes use their CURRENT role and permissions (not the ones frozen into the
// token when they logged in). Blocks deactivated or deleted accounts.
export const loadActiveUser = async (req, res, next) => {
  try {
    const account = await User.findById(req.userId).select("role permissions isActive").lean();
    if (!account) return res.status(401).json({ message: "This account no longer exists." });
    if (account.isActive === false) {
      return res.status(403).json({ message: DEACTIVATED_MESSAGE, code: ACCOUNT_DEACTIVATED });
    }
    req.userRole = account.role;
    req.userPermissions = Array.isArray(account.permissions) ? account.permissions : [];
    next();
  } catch (err) {
    console.error("[loadActiveUser]", err);
    return res.status(500).json({ message: "Server error." });
  }
};