import { hasCapability } from "../config/storePolicy.js";

// Run AFTER verifyToken. One gate per capability in config/storePolicy.js, so the
// rule for "who may import / export / assign" lives in one table.
export const requireCapability = (capability, message = "Access denied.") => (req, res, next) => {
  if (hasCapability({ role: req.userRole, permissions: req.userPermissions }, capability)) return next();
  return res.status(403).json({ message, code: "FORBIDDEN" });
};
