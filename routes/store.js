import MachineAssignment from "../models/MachineAssignment.js";
import express from "express";
import StoreItem, { PART_CLASSIFICATIONS } from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import StockOperationRequest from "../models/StockOperationRequest.js";
import StockItemHistory from "../models/StockItemHistory.js";
import PartAssignment from "../models/PartAssignment.js";
import SupplyLedger from "../models/SupplyLedger.js";
import Supply from "../models/Supply.js";
import Client from "../models/Client.js";
import AuditLog from "../models/AuditLog.js";
import { exactCI, normalizeSerial, normalizeStockCode } from "../utils/normalize.js";
import { runAtomic } from "../utils/atomic.js";
import { toCsv } from "../utils/csv.js";
import { verifyToken, requirePermission, requireAnyPermission, requireAdmin, requireSuperAdmin } from "../middleware/auth.js";
import { requireCapability } from "../middleware/storeAuth.js";
import { hasCapability, PAGE_SIZES } from "../config/storePolicy.js";
import { peekNextSerial } from "../utils/serial.js";
import { prefixForMachine } from "../utils/serialFormat.js";
import { MACHINE_TYPES, activeCategories, resolveActiveMachine, resolveMachine, canonicalMachine } from "../utils/machineCatalog.js";
import { runListQuery, parseListParams, filterRows, sortRows } from "../utils/storeQuery.js";
import { resolveStoreScope, filterInScope, rowInScope } from "../utils/storeScope.js";
import { validateDescription, validateStockCode, parsePositiveQuantity, normalizeClassification } from "../utils/storeValidation.js";
import {
  assertOperable, createDoc, fail, findOrCreateAllocation, getAllocation, getItem, getSettings, hasOwn, loadRows, ownerKeyFor,
  resolveOwnerId, serializeRow, sessionOptions, undoAllocationFields, withSession,
} from "../services/storeCore.js";
import { createInventoryItem, assertIssuanceOpen } from "../services/itemCreation.js";
import { reconcileLowStock } from "../services/lowStockService.js";
import { applyCorrection, requestCorrection } from "../services/correction.js";
import { archiveItem, restoreItem } from "../services/archive.js";
import { owedUnitsBySerial } from "../services/owed.js";
import { refreshCatalogIfStale } from "../services/machineCategories.js";
import importRouter from "./storeImport.js";
import assignRouter from "./storeAssign.js";
import adminRouter from "./storeAdmin.js";
import { recordManualMovement } from "../services/supply/stock.js";
import { ITEM_TYPES, itemTypeKeys, itemTypeOf, DEFAULT_ITEM_TYPE, lowStockThreshold } from "../models/itemTypes.js";
import { exactCI, isObjectIdString } from "../utils/normalize.js";
import { verifyToken, requirePermission, requireSuperAdmin } from "../middleware/auth.js";

const router = express.Router();
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const sendError = (res, err, fallback = 400) => {
  const duplicate = err.code === 11000;
  res.status(err.status || (duplicate ? 409 : fallback)).json({
    message: duplicate ? "A stock code or serial number already exists." : err.message,
    ...(duplicate ? { code: "DUPLICATE_STOCK_CODE" } : err.code && typeof err.code === "string" ? { code: err.code } : {}),
    ...(err.blockers ? { blockers: err.blockers } : {}),
  });
};
const actorOf = (req) => ({ id: req.userId, role: req.userRole });

// Machine master data may have changed on another server instance.
router.use((req, res, next) => { refreshCatalogIfStale().finally(next); });

// ── sub-routers that must match BEFORE the "/:id" routes ─────────────────────
router.use("/import", importRouter);       // FSR-STO-018..022
router.use("/assignments", assignRouter);  // FSR-STO-062, 067..069 (by assignment id)
router.use("/", adminRouter);              // settings, categories, exceptions, migration, owed

// FSR-STO-041 / 042 / 043: read-only preview of the next serial; it reserves nothing.
router.get("/next-serial", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    const entry = resolveActiveMachine(typeof req.query.machine === "string" ? req.query.machine : "");
    if (!entry) return res.status(400).json({ message: `machine must be one of ${MACHINE_TYPES.join(", ")}.` });
    res.json({ machine: entry.name, prefix: prefixForMachine(entry.name), serial: await peekNextSerial(entry.name), provisional: true });
  } catch (err) {
    res.status(500).json({ message: err.message, code: err.code || "SERIAL_PREVIEW_FAILED" });
  }
});

// ── GET /store - every owner row (unchanged contract, extended fields) ───────
router.get("/", verifyToken, async (req, res) => {
  try {
    let rows = filterInScope(resolveStoreScope(req), await loadRows());
    if (req.query.serial !== undefined) {
      if (typeof req.query.serial !== "string") return res.status(400).json({ message: "serial must be text." });
      const serial = req.query.serial.trim().toUpperCase();
      rows = rows.filter((row) => String(row.serialNumber || "").toUpperCase() === serial);
    }
    res.json(rows);
    const items = await populateClient(StoreItem.find().sort({ createdAt: -1 }));
    res.json(items.map(i=>({...i.toJSON(),lowStockThreshold:lowStockThreshold(i.itemType)})));
  } catch (err) {
    console.error("[store GET]", err);
    res.status(500).json({ message: "Unable to load Store inventory." });
  }
});

const queryContext = async () => {
  const owedBySerial = await owedUnitsBySerial();
  return { owedBySerial, resolveTab: (tab) => resolveMachine(tab)?.id ?? "__unknown_tab__" };
};

// ── GET /store/list - filter, search, stable sort, paging and summary cards ───
// FSR-STO-012, 013, 014, 070, 071. Summary and counts cover ALL matching rows.
router.get("/list", verifyToken, requireAnyPermission(["store", "supply"]), async (req, res) => {
  try {
    const params = parseListParams(req.query);
    const rows = filterInScope(resolveStoreScope(req), await loadRows({ archived: params.status === "archived" }));
    const result = runListQuery(rows, req.query, await queryContext());
    res.json({ rows: result.rows, total: result.total, page: result.page, pageSize: result.pageSize, pageCount: result.pageCount, rangeStart: result.rangeStart, rangeEnd: result.rangeEnd, summary: result.summary, pageSizes: PAGE_SIZES });
  } catch (err) {
    console.error("[store GET /list]", err);
    res.status(500).json({ message: "Unable to load Store inventory." });
  }
});

// ── GET /store/export - CSV of every matching row, all pages (FSR-STO-017) ───
router.get("/export", verifyToken, requireCapability("export", "You do not have permission to export Store records."), async (req, res) => {
  try {
    const params = parseListParams(req.query);
    const scope = resolveStoreScope(req);
    const rows = filterInScope(scope, await loadRows({ archived: params.status === "archived" }));
    const matching = sortRows(filterRows(rows, params, await queryContext()), params.sort, params.dir);
    const header = ["Item Type", "Serial", "Stock Code", "Description", "Machine Type", "Main or Spare", "Manufacturer Part Number", "Owner", "Assigned Machine", "Available Quantity", "Assigned Quantity", "Low Stock", "Status"];
    const body = matching.map((r) => [r.itemType, r.serialNumber, r.stockCode, r.machinePart, r.machine, r.classification ?? "", r.partNumber, r.clientName || "General Stock", r.assignedMachineText, r.quantity, r.assignedQuantity, r.lowStock ? r.lowStockLabel : "", r.archived ? "Archived" : "Active"]);
    await AuditLog.create({
      action: "store_exported", entity: "store", entityId: `export:${Date.now()}`, actor: req.userId,
      details: { role: req.userRole, filters: { tab: params.tab, q: params.q, itemType: params.itemType, classification: params.classification, lowStockOnly: params.lowStockOnly, owedOnly: params.owedOnly, status: params.status }, scope, rowCount: matching.length, columns: header },
    });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="store-inventory-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send("\ufeff" + toCsv(header, body));
    const { serialNumber, partNumber, machinePart, machine, quantity, clientId, itemType } = req.body;
    if (!serialNumber || !machinePart || !machine || quantity === undefined) {
      return res.status(400).json({ message: "Serial number, description, machine and quantity are required." });
    }
    const duplicate = await StoreItem.findOne({ serialNumber: exactCI(serialNumber) });
    if (duplicate) {
      return res.status(409).json({ message: "A part with this serial number already exists." });
    }
    let client = null;
    try {
      client = await resolveClientId(clientId);
    } catch (clientErr) {
      return res.status(400).json({ message: clientErr.message });
    }
    const item = await StoreItem.create({
      serialNumber,
      itemType: itemType || DEFAULT_ITEM_TYPE,
      partNumber: typeof partNumber === "string" ? partNumber : "",
      machinePart,
      machine,
      quantity: Number(quantity),
      client,
    });
    await recordManualMovement({ itemId: item._id, serialNumber: item.serialNumber, delta: item.quantity, balanceAfter: item.quantity, userId: req.userId });
    res.status(201).json(await populateClient(StoreItem.findById(item._id)));
  } catch (err) {
    console.error("[store GET /export]", err);
    res.status(500).json({ message: "Unable to export Store inventory." });
  }
});

// ── POST /store - register an item (FSR-STO-001, 035, 036, 057, 061) ─────────
router.post("/", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    const result = await runAtomic(async (session, undo, ctx) => createInventoryItem(req.body ?? {}, req.userId, session, undo, ctx), { budgetMs: 15000 });
    res.status(201).json(result.row);
  } catch (err) { sendError(res, err); }
});

// The old direct bulk endpoint skipped preview, confirmation and the import
// permission, which FSR-STO-019/020 require. It is closed; use /store/import.
router.post("/bulk", verifyToken, (req, res) =>
  res.status(410).json({ message: "Direct bulk import was replaced by the preview-and-confirm import workflow (POST /store/import/preview).", code: "USE_IMPORT_WORKFLOW" }));

// ── POST /store/:id/allocations ──────────────────────────────────────────────
router.post("/:id/allocations", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    const item = await getItem(req.params.id);
    if (hasOwn(req.body, "quantity") || hasOwn(req.body, "openingQuantity")) return res.status(400).json({ message: "A new allocation starts at zero. Use a receipt or approved adjustment to add stock." });
    if (!await StockAllocation.exists({ item: item._id })) return res.status(409).json({ message: "This legacy item has not been migrated to owner allocations. Run the Store allocation migration before creating additional balances.", code: "STORE_MIGRATION_REQUIRED" });
    const ownerId = await resolveOwnerId(req.body?.ownerId ?? req.body?.clientId);
    const allocation = await StockAllocation.create({ item: item._id, ownerType: ownerId ? "client" : "general", ownerId, ownerKey: ownerKeyFor(ownerId), quantity: 0, lowStock: { flagged: true, since: new Date() } });
    const client = ownerId ? await Client.findById(ownerId).select("companyName").lean() : null;
    res.status(201).json(serializeRow(item.toObject(), allocation.toObject(), client, { settings: (await getSettings()).toObject() }));
  } catch (err) {
    res.status(err.code === 11000 ? 409 : (err.status || 400)).json({ message: err.code === 11000 ? "This item already has an allocation for that owner." : err.message, ...(err.code === 11000 ? { code: "ALLOCATION_EXISTS" } : {}) });
  }
});

// ── Requests: transfers, adjustments and machine-type corrections ────────────
router.post("/requests", verifyToken, requireCapability("request"), async (req, res) => {
  try {
    const body = req.body ?? {};
    const type = body.type;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (type === "machine_correction") { // FSR-STO-077
      const request = await requestCorrection({ itemId: body.itemId, targetMachine: body.targetMachine, newStockCode: body.newStockCode, reason, evidence: body.evidenceDescription, userId: req.userId });
      return res.status(201).json(request);
    }
    if (reason.length < 3 || reason.length > 500) return res.status(400).json({ message: "Reason must contain 3 to 500 characters." });
    let payload;
    if (type === "transfer") {
      const quantity = Number(body.quantity);
      if (!isPositiveInteger(quantity)) return res.status(400).json({ message: "Transfer quantity must be a positive integer." });
      const source = await getAllocation(body.sourceAllocationId);
      const destination = await getAllocation(body.destinationAllocationId);
      await getItem(source.item, null, { operation: "transfer" });
      if (destination.ownerType === "client") {
        const owner = await Client.findById(destination.ownerId).select("isActive").lean();
        if (!owner || owner.isActive === false) return res.status(409).json({ message: "Stock cannot be transferred into an inactive or unavailable client allocation.", code: "INACTIVE_DESTINATION_OWNER" });
      }
      if (String(source._id) === String(destination._id)) return res.status(400).json({ message: "Source and destination allocations must be different." });
      if (String(source.item) !== String(destination.item)) return res.status(400).json({ message: "A transfer must move the same item between owner allocations." });
      if (source.quantity < quantity) return res.status(409).json({ message: `Insufficient available stock. Available quantity: ${source.quantity}.` });
      payload = { type, item: source.item, sourceAllocation: source._id, destinationAllocation: destination._id, quantity, reason };
    } else if (type === "adjustment") {
      const delta = Number(body.delta);
      if (!Number.isSafeInteger(delta) || delta === 0) return res.status(400).json({ message: "Adjustment must be a non-zero signed integer." });
      const allocation = await getAllocation(body.allocationId);
      await getItem(allocation.item, null, { operation: "adjustment" });
      if (delta < 0 && allocation.quantity < Math.abs(delta)) return res.status(409).json({ message: `Adjustment would underflow stock. Available quantity: ${allocation.quantity}.` });
      const evidenceDescription = typeof body.evidenceDescription === "string" ? body.evidenceDescription.trim() : "";
      if (evidenceDescription.length < 3 || evidenceDescription.length > 500) return res.status(400).json({ message: "Evidence of the count discrepancy is required (3 to 500 characters)." });
      payload = { type, item: allocation.item, allocation: allocation._id, quantity: delta, reason, evidenceDescription };
    } else {
      return res.status(400).json({ message: "Request type must be transfer, adjustment or machine_correction." });
    }
    res.status(201).json(await StockOperationRequest.create({ ...payload, requestedBy: req.userId, status: "Pending" }));
  } catch (err) { sendError(res, err); }
});

router.get("/requests", verifyToken, (req, res, next) => {
  if (req.userRole === "administrator" || req.userRole === "superadmin" || req.userPermissions?.includes("store")) return next();
  return res.status(403).json({ message: "Access denied." });
}, async (req, res) => {
  try {
    const isAdmin = req.userRole === "administrator" || req.userRole === "superadmin";
    const rows = await StockOperationRequest.find(isAdmin ? {} : { requestedBy: req.userId })
      .populate("item", "stockCode serialNumber itemType machinePart machine supersededBy")
      .populate({ path: "sourceAllocation", populate: { path: "ownerId", select: "companyName" } })
      .populate({ path: "destinationAllocation", populate: { path: "ownerId", select: "companyName" } })
      .populate({ path: "allocation", populate: { path: "ownerId", select: "companyName" } })
      .populate("requestedBy", "firstName surname email").populate("reviewedBy", "firstName surname email")
      .sort({ createdAt: -1 }).limit(200).lean();
    res.json(rows);
  } catch { res.status(500).json({ message: "Unable to load stock operation requests." }); }
});

router.patch("/requests/:id/approve", verifyToken, requireAdmin, async (req, res) => {
  try {
    const touched = [];
    const result = await runAtomic(async (session, undo, ctx) => {
      const request = await withSession(StockOperationRequest.findById(req.params.id), session);
      if (!request) throw fail(404, "Stock request not found.");
      if (String(request.requestedBy) === String(req.userId)) throw fail(403, "You cannot approve or reject your own stock request.", "SELF_APPROVAL_NOT_ALLOWED");
      if (request.status !== "Pending") throw fail(409, "This stock request has already been reviewed.", "REQUEST_ALREADY_REVIEWED");
      const opts = sessionOptions(session);
      const movementIds = [];
      let newItem = null;
      const itemType = String(it.itemType ?? "").trim().toLowerCase() || DEFAULT_ITEM_TYPE;
      if (!itemTypeKeys.includes(itemType)) return res.status(400).json({ message: `${label}: item type must be one of ${itemTypeKeys.join(", ")}.` });

      const rawQty = it.quantity;
      const quantity = typeof rawQty === "number" || (typeof rawQty === "string" && rawQty.trim() !== "") ? Number(rawQty) : NaN;
      if (!Number.isFinite(quantity) || quantity < 0) {
        return res.status(400).json({ message: `${label}: quantity must be 0 or more.` });
      }

      if (request.type === "transfer") {
        const source = await getAllocation(request.sourceAllocation, session);
        const destination = await getAllocation(request.destinationAllocation, session);
        await getItem(source.item, session, { operation: "transfer" });
        if (destination.ownerType === "client") {
          const owner = await withSession(Client.findById(destination.ownerId).select("isActive").lean(), session);
          if (!owner || owner.isActive === false) throw fail(409, "Stock cannot be transferred into an inactive or unavailable client allocation.", "INACTIVE_DESTINATION_OWNER");
        }
        if (String(source.item) !== String(destination.item)) throw fail(409, "The source and destination allocations no longer reference the same item.");
        if (source.quantity < request.quantity) throw fail(409, `Insufficient stock at approval. Available quantity: ${source.quantity}.`);
        await ctx.step("stock-transfer-debit");
        const debited = await StockAllocation.findOneAndUpdate({ _id: source._id, quantity: { $gte: request.quantity } }, { $inc: { quantity: -request.quantity } }, { new: true, ...opts });
        if (!debited) throw fail(409, "Insufficient stock at approval.");
        if (undo) undo.push(() => undoAllocationFields(source._id, { quantity: request.quantity }));
        await ctx.step("stock-transfer-credit");
        const credited = await StockAllocation.findByIdAndUpdate(destination._id, { $inc: { quantity: request.quantity } }, { new: true, ...opts });
        if (!credited) throw fail(409, "The destination allocation no longer exists.");
        if (undo) undo.push(() => undoAllocationFields(destination._id, { quantity: -request.quantity }));
        const movements = await StockMovement.create([
          { item: source.item, allocation: source._id, ownerType: source.ownerType, ownerId: source.ownerId, movementType: "transfer_out", quantityChange: -request.quantity, balanceBefore: source.quantity, balanceAfter: debited.quantity, operationRequest: request._id, destinationAllocation: destination._id, reason: request.reason, createdBy: req.userId },
          { item: destination.item, allocation: destination._id, ownerType: destination.ownerType, ownerId: destination.ownerId, movementType: "transfer_in", quantityChange: request.quantity, balanceBefore: destination.quantity, balanceAfter: credited.quantity, operationRequest: request._id, sourceAllocation: source._id, reason: request.reason, createdBy: req.userId },
        ], { ordered: true, ...opts });
        if (undo) for (const m of movements) undo.push(() => StockMovement.collection.deleteOne({ _id: m._id }));
        movementIds.push(...movements.map((m) => m._id));
        touched.push(source._id, destination._id);
      } else if (request.type === "adjustment") {
        const allocation = await getAllocation(request.allocation, session);
        await getItem(allocation.item, session, { operation: "adjustment" });
        const delta = request.quantity;
        await ctx.step("stock-adjustment-post");
        const filter = { _id: allocation._id };
        if (delta < 0) filter.quantity = { $gte: Math.abs(delta) };
        const updated = await StockAllocation.findOneAndUpdate(filter, { $inc: { quantity: delta } }, { new: true, ...opts });
        if (!updated) throw fail(409, "The adjustment would reduce stock below zero.");
        if (undo) undo.push(() => undoAllocationFields(allocation._id, { quantity: -delta }));
        const movement = await createDoc(StockMovement, { item: allocation.item, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId, movementType: "adjustment", quantityChange: delta, balanceBefore: allocation.quantity, balanceAfter: updated.quantity, operationRequest: request._id, reason: request.reason, evidenceDescription: request.evidenceDescription, createdBy: req.userId }, session, undo);
        movementIds.push(movement._id);
        touched.push(allocation._id);
      } else if (request.type === "machine_correction") {
        const applied = await applyCorrection(request, { id: req.userId, role: req.userRole }, session, undo, ctx);
        newItem = applied.newItem._id;
        touched.push(...applied.allocationIds);
      }

      await ctx.step("stock-request-approve");
      const set = { status: "Approved", reviewedBy: req.userId, reviewedAt: new Date(), movementIds };
      if (newItem) set["correction.newItem"] = newItem;
      const updatedRequest = await StockOperationRequest.findOneAndUpdate({ _id: request._id, status: "Pending" }, { $set: set }, { new: true, ...opts });
      if (!updatedRequest) throw fail(409, "This stock request was reviewed by another administrator.");
      if (undo) undo.push(() => StockOperationRequest.collection.updateOne({ _id: request._id }, { $set: { status: "Pending", reviewedBy: null, reviewedAt: null, movementIds: [] } }));
      return updatedRequest;
    }, { budgetMs: 15000 });
    reconcileLowStock(touched).catch((e) => console.error("[low stock]", e.message));
    res.json(result);
  } catch (err) {
    console.error("[store request approve]", err.message);
    res.status(err.status || 500).json({ message: err.message, ...(err.code && typeof err.code === "string" ? { code: err.code } : {}), ...(err.blockers ? { blockers: err.blockers } : {}) });
  }
});
      rows.push({ serialNumber, itemType, partNumber, machinePart, machine, quantity, client });
    }

router.patch("/requests/:id/reject", verifyToken, requireAdmin, async (req, res) => {
  try {
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length < 3 || reason.length > 500) return res.status(400).json({ message: "Rejection reason must contain 3 to 500 characters." });
    const request = await StockOperationRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ message: "Stock request not found." });
    if (String(request.requestedBy) === String(req.userId)) return res.status(403).json({ message: "You cannot approve or reject your own stock request." });
    const updated = await StockOperationRequest.findOneAndUpdate({ _id: request._id, status: "Pending" }, { $set: { status: "Rejected", reviewedBy: req.userId, reviewedAt: new Date(), rejectionReason: reason } }, { new: true });
    if (!updated) return res.status(409).json({ message: "This stock request has already been reviewed." });
    res.json(updated);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// ── POST /store/receipts ─────────────────────────────────────────────────────
router.post("/receipts", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    const body = req.body ?? {};
    const quantity = Number(body.quantity);
    if (!isPositiveInteger(quantity)) return res.status(400).json({ message: "Receipt quantity must be a positive integer." });
    const receiptReference = typeof body.receiptReference === "string" ? body.receiptReference.trim() : "";
    const sourceReference = typeof body.sourceReference === "string" ? body.sourceReference.trim() : "";
    const evidenceDescription = typeof body.evidenceDescription === "string" ? body.evidenceDescription.trim() : "";
    if (!receiptReference || receiptReference.length > 100) return res.status(400).json({ message: "A unique receipt reference is required (max 100 characters)." });
    if (!sourceReference || sourceReference.length > 150) return res.status(400).json({ message: "A source reference is required (max 150 characters)." });
    if (evidenceDescription.length < 3 || evidenceDescription.length > 500) return res.status(400).json({ message: "Receipt evidence is required (3 to 500 characters)." });
    const receiptDate = new Date(body.receiptDate);
    if (!body.receiptDate || Number.isNaN(receiptDate.getTime())) return res.status(400).json({ message: "A valid receipt date is required." });
    if (!body.itemId && !body.serialNumber) return res.status(400).json({ message: "Select an existing item or consumable serial number." });
    const item = body.itemId ? await getItem(body.itemId) : await StoreItem.findOne({ serialNumber: exactCI(normalizeSerial(body.serialNumber)) });
    if (!item || item.isActive === false) return res.status(404).json({ message: "The selected stock item or serial number was not found." });
    if (item.supersededBy) return res.status(409).json({ message: "This item was superseded by a corrected item.", code: "ITEM_SUPERSEDED" });
    assertOperable(item, "receipt");
    if (body.itemId && body.serialNumber && normalizeSerial(item.serialNumber) !== normalizeSerial(body.serialNumber)) return res.status(400).json({ message: "The supplied item ID and serial number do not match." });
    if (!await StockAllocation.exists({ item: item._id })) return res.status(409).json({ message: "This legacy item has not been migrated to owner allocations. Run the Store allocation migration before recording receipts.", code: "STORE_MIGRATION_REQUIRED" });
    const ownerId = await resolveOwnerId(body.ownerId ?? body.clientId);
    const receiptKey = normalizeSerial(receiptReference);
    const preparedAllocation = await findOrCreateAllocation(item._id, ownerId, null, null);
    const result = await runAtomic(async (session, undo, ctx) => {
      if (await withSession(StockMovement.exists({ receiptReference: receiptKey }), session)) throw fail(409, "This receipt reference has already been used.", "DUPLICATE_RECEIPT_REFERENCE");
      const allocation = await getAllocation(preparedAllocation._id, session);
      const before = allocation.quantity;
      await ctx.step("stock-receipt-post");
      const updated = await StockAllocation.findByIdAndUpdate(allocation._id, { $inc: { quantity } }, { new: true, ...sessionOptions(session) });
      if (!updated) throw fail(409, "The selected stock allocation no longer exists.");
      if (undo) undo.push(() => undoAllocationFields(allocation._id, { quantity: -quantity }));
      const movement = await createDoc(StockMovement, { item: item._id, allocation: allocation._id, ownerType: allocation.ownerType, ownerId: allocation.ownerId, movementType: "receipt", quantityChange: quantity, balanceBefore: before, balanceAfter: updated.quantity, receiptReference: receiptKey, sourceReference, evidenceDescription, effectiveAt: receiptDate, reason: `Stock receipt ${receiptReference}`, createdBy: req.userId }, session, undo);
      const client = ownerId ? await withSession(Client.findById(ownerId).select("companyName isActive").lean(), session) : null;
      return { row: serializeRow(item.toObject(), updated.toObject(), client, { settings: (await getSettings(session)).toObject() }), movementId: movement._id, allocationId: allocation._id };
    });
    reconcileLowStock([result.allocationId]).catch((e) => console.error("[low stock]", e.message));
    res.status(201).json({ row: result.row, movementId: result.movementId });
    try {
      const created = await StoreItem.insertMany(rows, { ordered: true });
      await StoreItem.populate(created, { path: "client", select: "companyName" });
      for (const c of created) await recordManualMovement({ itemId: c._id, serialNumber: c.serialNumber, delta: c.quantity, balanceAfter: c.quantity, userId: req.userId });
      res.status(201).json({ created });
    } catch (err) {
      // Lost a race with another save. Remove anything this request managed to
      // insert so the chunk stays all-or-nothing.
      const insertedIds = Object.values(err.insertedIds || {});
      if (insertedIds.length) await StoreItem.deleteMany({ _id: { $in: insertedIds } }).catch(() => {});
      if (err.code === 11000) {
        return res.status(409).json({ message: "A part with one of these serial numbers already exists. Nothing was saved." });
      }
      throw err;
    }
  } catch (err) {
    const duplicate = err.code === 11000 || err.code === "DUPLICATE_RECEIPT_REFERENCE";
    res.status(err.status || (duplicate ? 409 : 400)).json({ message: duplicate ? "This receipt reference has already been used." : err.message, ...(duplicate ? { code: "DUPLICATE_RECEIPT_REFERENCE" } : typeof err.code === "string" ? { code: err.code } : {}) });
  }
});

// ── PATCH /store/:id - metadata only (FSR-STO-004, 006, 057, 059, 060) ───────
async function updateMetadata(req, res) {
  try {
    const body = req.body ?? {};
    const immutableFields = ["machine", "machineType", "machineCategory", "quantity", "openingQuantity", "owner", "ownerId", "client", "clientId", "allocationId", "serialNumber", "legacySerialNumber", "refNo", "itemType", "type"];
    const forbidden = immutableFields.filter((f) => hasOwn(body, f));
    if (forbidden.length) {
      // FSR-STO-077: a wrong machine type is corrected through the audited process, not edited.
      const machineEdit = forbidden.some((f) => f === "machine" || f === "machineType" || f === "machineCategory");
      return res.status(400).json({ message: `These fields cannot be changed through metadata editing: ${forbidden.join(", ")}.${machineEdit ? " To fix a wrong machine type, submit a machine-type correction request." : ""}`, code: machineEdit ? "MACHINE_TYPE_CORRECTION_REQUIRED" : "IMMUTABLE_STOCK_FIELD" });
    }
    const allowed = ["description", "machinePart", "stockCode", "partNumber", "manufacturerPartNumber", "classification"];
    const unsupported = Object.keys(body).filter((f) => !allowed.includes(f));
    if (unsupported.length) return res.status(400).json({ message: `Unsupported metadata field(s): ${unsupported.join(", ")}.`, code: "UNSUPPORTED_METADATA_FIELD" });

    const result = await runAtomic(async (session, undo, ctx) => {
      const item = await withSession(StoreItem.findById(req.params.id).select("+stockCodeKey"), session);
      if (!item || item.isActive === false) throw fail(404, "Stock item not found.");
      if (item.supersededBy) throw fail(409, "This item was superseded by a corrected item.", "ITEM_SUPERSEDED");
      if (item.itemType === "Consumable") {
        if (hasOwn(body, "partNumber") || hasOwn(body, "manufacturerPartNumber")) throw fail(400, "Consumables cannot include a manufacturer part number.", "CONSUMABLE_PART_NUMBER_NOT_ALLOWED");
        if (hasOwn(body, "classification") && body.classification !== null && body.classification !== "") throw fail(400, "Consumables have no Main or Spare classification.", "CONSUMABLE_CLASSIFICATION_NOT_ALLOWED");
      }
      const updates = {};
      if (hasOwn(body, "description") || hasOwn(body, "machinePart")) {
        const d = validateDescription(body.description ?? body.machinePart);
        if (d.errors.length) throw fail(400, d.errors[0].reason, d.errors[0].code);
        updates.machinePart = d.value;
      }
      if (hasOwn(body, "stockCode")) {
        const c = validateStockCode(body.stockCode);
        if (c.errors.length) throw fail(400, c.errors[0].reason, c.errors[0].code);
        const dup = await withSession(StoreItem.findOne({ stockCodeKey: normalizeStockCode(c.value), _id: { $ne: item._id } }).select("_id"), session);
        if (dup) throw fail(409, `Stock code "${c.value}" is already assigned to another item.`, "DUPLICATE_STOCK_CODE");
        updates.stockCode = c.value;
      }
      if (hasOwn(body, "partNumber") || hasOwn(body, "manufacturerPartNumber")) {
        const pn = String(body.manufacturerPartNumber ?? body.partNumber ?? "").trim();
        if (pn.length > 100) throw fail(400, "Manufacturer part number must be 100 characters or fewer.");
        updates.partNumber = pn;
      }
      if (hasOwn(body, "classification") && item.itemType === "Part") {
        if (item.classificationStatus === "pending_review" || !item.classification) throw fail(409, "This part's classification is in the migration exception queue; a Super Admin resolves it with evidence.", "USE_EXCEPTION_QUEUE");
        const cls = normalizeClassification(body.classification);
        if (!cls) throw fail(400, "Choose Main or Spare.", "CLASSIFICATION_REQUIRED");
        updates.classification = cls;
      }
      const changed = Object.keys(updates).filter((k) => String(item[k] ?? "") !== String(updates[k] ?? ""));
      if (!changed.length) return item.toObject();
      const before = Object.fromEntries(changed.map((k) => [k, item[k] ?? ""]));
      const old = Object.fromEntries(changed.map((k) => [k, item[k] ?? null]));
      if (changed.includes("stockCode")) old.stockCodeKey = item.stockCodeKey;
      for (const [k, v] of Object.entries(updates)) item[k] = v;
      item.updatedBy = req.userId;
      await ctx.step("store-item-metadata-save");
      await item.save(session ? { session } : {});
      if (undo) undo.push(() => {
        const restore = { $set: { ...old } };
        if (changed.includes("stockCode") && old.stockCodeKey === undefined) { delete restore.$set.stockCodeKey; restore.$unset = { stockCodeKey: "" }; }
        return StoreItem.collection.updateOne({ _id: item._id }, restore);
      });
      const after = Object.fromEntries(changed.map((k) => [k, item[k] ?? ""]));
      await createDoc(StockItemHistory, { item: item._id, action: changed.includes("classification") ? "classification_changed" : "metadata_updated", before, after, changedFields: changed, changedBy: req.userId }, session, undo);
      return item.toObject();
    });
    res.json({ itemId: result._id, refNo: result.refNo, itemType: result.itemType, stockCode: result.stockCode, serialNumber: result.serialNumber, partNumber: result.partNumber, manufacturerPartNumber: result.partNumber, machinePart: result.machinePart, description: result.machinePart, machine: canonicalMachine(result.machine), classification: result.itemType === "Consumable" ? null : result.classification ?? null });
  } catch (err) { sendError(res, err); }
}
router.patch("/:id", verifyToken, requirePermission("store"), updateMetadata);
router.put("/:id", verifyToken, requirePermission("store"), updateMetadata);

router.patch("/:id/quantity", verifyToken, requirePermission("store"), (req, res) =>
  res.status(409).json({ message: "Direct quantity changes are disabled. Submit a stock adjustment request for administrator approval.", code: "APPROVAL_REQUIRED" }));

// ── Assignments for one item (FSR-STO-061, 062) ──────────────────────────────
router.use("/:id/assignments", (req, res, next) => { req.itemId = req.params.id; next(); }, assignRouter);

// ── Archive / restore (FSR-STO-010) ──────────────────────────────────────────
router.post("/:id/archive", verifyToken, requireSuperAdmin, async (req, res) => {
  try {
    const item = await runAtomic(async (session, undo) => archiveItem({ itemId: req.params.id, userId: req.userId, reason: req.body?.reason, confirmed: req.body?.confirmed }, session, undo));
    res.json({ itemId: item._id, archived: true, serialNumber: item.serialNumber });
  } catch (err) { sendError(res, err, 409); }
});
router.post("/:id/restore", verifyToken, requireSuperAdmin, async (req, res) => {
  try {
    const item = await runAtomic(async (session, undo) => restoreItem({ itemId: req.params.id, userId: req.userId }, session, undo));
    res.json({ itemId: item._id, archived: false, serialNumber: item.serialNumber });
  } catch (err) { sendError(res, err, 409); }
    if (!Number.isFinite(delta)) return res.status(400).json({ message: "delta must be a finite number." });
    // ONE conditional step in the database (was read, add, save): a Supply approval that lands at the
    // same moment can no longer be overwritten by a stale copy. The result is clamped at 0 as before.
    const before = await StoreItem.findOneAndUpdate(
      { _id: req.params.id },
      [{ $set: { quantity: { $max: [0, { $add: ["$quantity", delta] }] } } }],
      { returnDocument: "before" }
    );
    if (!before) return res.status(404).json({ message: "Item not found." });
    const balanceAfter = Math.max(0, before.quantity + delta);
    await recordManualMovement({ itemId: before._id, serialNumber: before.serialNumber, delta: balanceAfter - before.quantity, balanceAfter, userId: req.userId });
    const item = await StoreItem.findById(before._id).populate("client", "companyName");
    res.json({...item.toJSON(),lowStockThreshold:lowStockThreshold(item.itemType)});
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── GET /store/:id - details (FSR-STO-011) ───────────────────────────────────
router.get("/:id", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    const item = await getItem(req.params.id, null, { includeArchived: true });
    const rows = (await loadRows({ archived: item.isActive === false })).filter((r) => String(r.itemId) === String(item._id));
    const scope = resolveStoreScope(req);
    if (rows.length && !rows.some((r) => rowInScope(scope, r))) return res.status(404).json({ message: "Stock item not found." });
    const [lastMovement, creator, updater, lastMover] = await Promise.all([
      StockMovement.findOne({ item: item._id }).sort({ createdAt: -1 }).select("createdAt createdBy").lean(),
      item.createdBy ? (await import("../models/User.js")).default.findById(item.createdBy).select("firstName surname").lean() : null,
      item.updatedBy ? (await import("../models/User.js")).default.findById(item.updatedBy).select("firstName surname").lean() : null,
      null,
    ]);
    const User = (await import("../models/User.js")).default;
    const moveActor = lastMovement?.createdBy ? await User.findById(lastMovement.createdBy).select("firstName surname").lean() : null;
    const name = (u) => (u ? `${u.firstName} ${u.surname}`.trim() : null);
    const metaAt = item.updatedAt; const moveAt = lastMovement?.createdAt;
    const lastUpdate = moveAt && moveAt > metaAt ? { at: moveAt, by: name(moveActor) } : { at: metaAt, by: name(updater) };
    res.json({
      recordId: String(item._id), refNo: item.refNo, serialNumber: item.serialNumber, itemType: item.itemType, stockCode: item.stockCode, description: item.machinePart,
      machine: canonicalMachine(item.machine), classification: item.itemType === "Consumable" ? null : item.classification ?? null, classificationStatus: item.itemType === "Consumable" ? null : item.classificationStatus ?? null,
      manufacturerPartNumber: item.partNumber, archived: item.isActive === false, supersededBy: item.supersededBy, correctedFrom: item.correctedFrom, correctionLink: item.correctionLink,
      legacySerialAccepted: item.legacySerialAccepted ?? null,
      created: { at: item.createdAt, by: name(creator) }, lastUpdated: lastUpdate,
      allocations: rows, assignedMachines: rows.flatMap((r) => r.assignedMachines.map((a) => ({ ...a, allocationId: r.allocationId }))),
    });
  } catch (err) { sendError(res, err); }
    // Query updates skip the model hook, so keep consumables free of part numbers here.
    const current = await StoreItem.findById(req.params.id).select("itemType quantity").lean();
    if (!current) return res.status(404).json({ message: "Item not found." });
    const changes = { ...req.body };
    if (await MachineAssignment.exists({ storeItem: req.params.id })) {
      const protectedKeys = ["serialNumber", "partNumber", "machinePart", "itemType", "machine"];
      const original = await StoreItem.findById(req.params.id).lean();
      if (Object.keys(changes).some(k => k.startsWith("$")) || protectedKeys.some(k => k in changes && String(changes[k] ?? "") !== String(original[k] ?? ""))) return res.status(409).json({ message: "Assigned machine parts cannot have their identity changed." });
    }
    if (ITEM_TYPES[itemTypeOf(changes.itemType || current.itemType)]?.hasPartNumber === false) changes.partNumber = "";

    const item = await populateClient(
      StoreItem.findByIdAndUpdate(req.params.id, changes, {
        new: true,
        runValidators: true,
      })
    );
    if (!item) return res.status(404).json({ message: "Item not found." });
    const delta = item.quantity - (current.quantity ?? item.quantity);
    await recordManualMovement({ itemId: item._id, serialNumber: item.serialNumber, delta, balanceAfter: item.quantity, userId: req.userId });
    res.json({...item.toJSON(),lowStockThreshold:lowStockThreshold(item.itemType)});
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// ── GET /store/:id/history - unified timeline (FSR-STO-027, 059) ─────────────
router.get("/:id/history", verifyToken, requirePermission("store"), async (req, res) => {
  try {
    const item = await getItem(req.params.id, null, { includeArchived: true });
    const rows = (await loadRows({ archived: item.isActive === false })).filter((r) => String(r.itemId) === String(item._id));
    if (rows.length && !rows.some((r) => rowInScope(resolveStoreScope(req), r))) return res.status(404).json({ message: "Stock item not found." });
    const [metadata, movements, ledger, allocations] = await Promise.all([
      StockItemHistory.find({ item: item._id }).populate("changedBy", "firstName surname").sort({ createdAt: -1 }).lean(),
      StockMovement.find({ item: item._id }).populate("createdBy", "firstName surname").populate("ownerId", "companyName").populate("relatedSupply", "refNo").sort({ createdAt: -1 }).lean(),
      SupplyLedger.find({ serialNumber: item.serialNumber, type: { $in: ["settled", "reversed"] } }).populate("createdBy", "firstName surname").populate("client", "companyName").sort({ createdAt: -1 }).lean(),
      StockAllocation.find({ item: item._id }).lean(),
    ]);
    const actor = (u) => (u ? `${u.firstName ?? ""} ${u.surname ?? ""}`.trim() : "System");
    const timeline = [
      ...movements.map((m) => ({ id: m._id, at: m.createdAt, kind: "movement", type: m.movementType, quantity: m.quantityChange, scope: m.balanceScope ?? "available", actor: m.systemCreated ? "System" : actor(m.createdBy), owner: m.ownerId?.companyName ?? "General Stock", machine: m.machine?.serial ?? "", counterpartMachine: m.counterpartMachine?.serial ?? "", reference: m.receiptReference || m.relatedSupply?.refNo || (m.operationRequest ? String(m.operationRequest) : "") || m.reason, reason: m.reason })),
      ...ledger.map((l) => ({ id: l._id, at: l.createdAt, kind: "ledger", type: l.type === "settled" ? "repayment" : "reversal", quantity: l.qtyChange, scope: "obligation", actor: actor(l.createdBy), owner: l.client?.companyName ?? "", reference: l.note || String(l.relatedSupply ?? ""), reason: l.note })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at));
    // The available-scope movements must add up to each allocation's balance.
    const reconciliation = allocations.map((a) => {
      const sum = movements.filter((m) => String(m.allocation) === String(a._id) && (m.balanceScope ?? "available") === "available").reduce((s, m) => s + m.quantityChange, 0);
      return { allocationId: a._id, movementSum: sum, balance: a.quantity, ok: sum === a.quantity };
    });
    res.json({ metadata, movements, timeline, reconciliation });
  } catch (err) { res.status(err.status || 500).json({ message: err.message }); }
});

// ── DELETE /store/:id - only an unused, empty item (unchanged rules) ─────────
router.delete("/:id", verifyToken, requireSuperAdmin, async (req, res) => {
  try {
    const item = await getItem(req.params.id, null, { includeArchived: true });
    const [hasAllocation, hasAllocationStock, movements, hasHistory, hasSupply, hasRequests, hasAssignments] = await Promise.all([
      StockAllocation.exists({ item: item._id }),
      StockAllocation.exists({ item: item._id, $or: [{ quantity: { $gt: 0 } }, { assignedQuantity: { $gt: 0 } }] }),
      StockMovement.find({ item: item._id }).select("movementType quantityChange").lean(),
      StockItemHistory.exists({ item: item._id }),
      Supply.exists({ $or: [{ storeItem: item._id }, { serialNumber: item.serialNumber }] }),
      StockOperationRequest.exists({ item: item._id }),
      PartAssignment.exists({ item: item._id }),
    ]);
    let hasLegacyStock = false;
    if (!hasAllocation) hasLegacyStock = Number((await StoreItem.findById(item._id).select("+quantity").lean())?.quantity) > 0;
    const hasOperationalMovement = movements.some((m) => !["opening", "migration_opening"].includes(m.movementType) || m.quantityChange !== 0);
    // Parts always have a "classification_set" history row; that alone is not activity.
    const historyRows = hasHistory ? await StockItemHistory.find({ item: item._id, action: { $ne: "classification_set" } }).limit(1).lean() : [];
    if (hasAllocationStock || hasLegacyStock || hasOperationalMovement || historyRows.length || hasSupply || hasRequests || hasAssignments) {
      return res.status(409).json({ message: "This item has stock, transaction, supply or audit history and cannot be permanently deleted. Archive it instead." });
    }
    await StockMovement.collection.deleteMany({ item: item._id });
    await StockItemHistory.collection.deleteMany({ item: item._id });
    await StockAllocation.deleteMany({ item: item._id });
    await StoreItem.deleteOne({ _id: item._id });
    res.json({ message: "Empty stock item deleted." });
  } catch (err) { res.status(err.status || 500).json({ message: err.message }); }
    if (await MachineAssignment.exists({ storeItem: req.params.id })) return res.status(409).json({ message: "This item is referenced by installed machine stock. Resolve the assignment before deleting it." });
    const item = await StoreItem.findByIdAndDelete(req.params.id);
    if (!item) return res.status(404).json({ message: "Item not found." });
    res.json({ message: "Item deleted." });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

export default router;
