// Store configuration and governance endpoints: machine master data, thresholds,
// the migration exception queue and the owed-stock view. Mounted at /store.
import express from "express";
import AuditLog from "../models/AuditLog.js";
import StoreSettings from "../models/StoreSettings.js";
import { verifyToken, requireAdmin, requireAnyPermission, requireSuperAdmin } from "../middleware/auth.js";
import { requireCapability } from "../middleware/storeAuth.js";
import { allCategories } from "../utils/machineCatalog.js";
import { toCsv } from "../utils/csv.js";
import { createCategory, deactivationBlockers, listCategories, setCategoryActive, updateCategory } from "../services/machineCategories.js";
import { resyncLowStockFlags } from "../services/lowStockService.js";
import { listExceptions, resolveException } from "../services/exceptions.js";
import { previewMigration,applyMigration } from "../services/migration.js";
import { owedView } from "../services/owed.js";
import { getSettings, hasOwn } from "../services/storeCore.js";
import { resolveStoreScope, rowInScope } from "../utils/storeScope.js";

const router = express.Router();
const send = (res, err) => res.status(err.status || 500).json({ message: err.message, ...(typeof err.code === "string" ? { code: err.code } : {}), ...(err.blockers ? { blockers: err.blockers } : {}) });

// ── machine master data (FSR-STO-005, 028, 054..056) ─────────────────────────
router.get("/machine-categories", verifyToken, async (req, res) => {
  try { res.json(await listCategories()); } catch (err) { send(res, err); }
});
router.post("/machine-categories", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.status(201).json(await createCategory(req.body ?? {}, req.userId)); } catch (err) { send(res, err); }
});
router.patch("/machine-categories/:id", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json(await updateCategory(req.params.id, req.body ?? {}, req.userId)); } catch (err) { send(res, err); }
});
router.get("/machine-categories/:id/blockers", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json({ blockers: await deactivationBlockers(req.params.id) }); } catch (err) { send(res, err); }
});
router.post("/machine-categories/:id/deactivate", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json(await setCategoryActive(req.params.id, false, req.userId)); } catch (err) { send(res, err); }
});
router.post("/machine-categories/:id/reactivate", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json(await setCategoryActive(req.params.id, true, req.userId)); } catch (err) { send(res, err); }
});

// ── settings: low-stock thresholds, kept separate (FSR-STO-015, 073) ─────────
router.get("/settings", verifyToken, async (req, res) => {
  try {
    const s = (await getSettings()).toObject();
    res.json({ partLowStockThreshold: s.partLowStockThreshold, consumableLowStockThreshold: s.consumableLowStockThreshold, serialIssuanceBlocked: s.serialIssuanceBlocked });
  } catch (err) { send(res, err); }
});
router.put("/settings", verifyToken, requireCapability("configure", "Only a Super Admin can change Store settings."), async (req, res) => {
  try {
    const body = req.body ?? {};
    const set = {};
    for (const key of ["partLowStockThreshold", "consumableLowStockThreshold"]) {
      if (!hasOwn(body, key)) continue;
      const v = body[key];
      if (!(Number.isSafeInteger(v) || (typeof v === "string" && /^\d{1,9}$/.test(v.trim())))) return res.status(400).json({ message: `${key} must be a whole number of 0 or more.`, code: "INVALID_THRESHOLD" });
      const n = Number(v);
      if (n < 0) return res.status(400).json({ message: `${key} must be a whole number of 0 or more.`, code: "INVALID_THRESHOLD" });
      set[key] = n;
    }
    if (!Object.keys(set).length) return res.status(400).json({ message: "Provide partLowStockThreshold and/or consumableLowStockThreshold.", code: "NOTHING_TO_UPDATE" });
    await getSettings();
    const before = (await StoreSettings.findById("store").lean());
    const after = await StoreSettings.findByIdAndUpdate("store", { $set: { ...set, updatedBy: req.userId } }, { new: true }).lean(); // only the supplied threshold changes
    await resyncLowStockFlags();
    await AuditLog.create({ action: "store_settings_updated", entity: "store_settings", entityId: "store", actor: req.userId, details: { before: { part: before.partLowStockThreshold, consumable: before.consumableLowStockThreshold }, after: { part: after.partLowStockThreshold, consumable: after.consumableLowStockThreshold } } });
    res.json({ partLowStockThreshold: after.partLowStockThreshold, consumableLowStockThreshold: after.consumableLowStockThreshold });
  } catch (err) { send(res, err); }
});

// ── migration + exception queue (FSR-STO-051, 057) ───────────────────────────
router.get("/migration/preview", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json(await previewMigration()); } catch (err) { send(res, err); }
});
router.post("/migration/apply",verifyToken,requireSuperAdmin,async(req,res)=>{
 try{if(req.body?.confirmed!==true)return res.status(400).json({message:'Confirm that a verified backup exists and review the metadata migration preview first.'});
 const result=await applyMigration({userId:req.userId});res.json(result);
 }catch(err){send(res,err);}
});
router.get("/exceptions", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json(await listExceptions({ kind: req.query.kind, status: req.query.status ?? "open" })); } catch (err) { send(res, err); }
});
router.post("/exceptions/:id/resolve", verifyToken, requireSuperAdmin, async (req, res) => {
  try { res.json(await resolveException({ id: req.params.id, resolution: req.body?.resolution, classification: req.body?.classification, evidence: req.body?.evidence, userId: req.userId })); } catch (err) { send(res, err); }
});

// ── owed stock (FSR-STO-024..026): same ledger as Supply ─────────────────────
// Same scope rule as the Store list (FSR-STO-017 / 027): out-of-scope obligations are not returned.
const scopedOwed = async (req) => {
  const scope = resolveStoreScope(req);
  const view = await owedView({ client: req.query.client, machine: req.query.machine, part: req.query.part, status: req.query.status, from: req.query.from, to: req.query.to });
  const rows = view.rows.filter((r) => rowInScope(scope, { machineCategory: r.machineCategory, ownerId: r.clientId }));
  return { rows, totalOwed: rows.reduce((s, r) => s + r.owed, 0) };
};
router.get("/owed", verifyToken, requireAdmin, requireAnyPermission(["supply", "store"]), async (req, res) => {
  try { res.json(await scopedOwed(req)); }
  catch (err) { send(res, err); }
});
router.get("/owed/export", verifyToken, requireAdmin, requireAnyPermission(["supply","store"]), async (req, res) => {
  try {
    const { rows } = await scopedOwed(req);
    await AuditLog.create({ action: "store_owed_exported", entity: "store", entityId: `owed-export:${Date.now()}`, actor: req.userId, details: { role: req.userRole, scope:resolveStoreScope(req), filters: req.query, rowCount: rows.length } });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="owed-stock-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send("\ufeff" + toCsv(["Client", "Serial", "Stock Code", "Part", "Machine Type", "Source Machine", "Allocation", "Owed", "Status", "Last Taken"], rows.map((r) => [r.clientName, r.serialNumber, r.stockCode, r.part, r.machine,r.sourceMachineSerial??"",r.sourceAllocation??"", r.owed, r.status, r.lastTakenAt ? new Date(r.lastTakenAt).toISOString().slice(0, 10) : ""])));
  } catch (err) { send(res, err); }
});

export default router;
