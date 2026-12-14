import SupplyImportBatch from "../../../models/SupplyImportBatch.js";
import {lowStockNotices} from "../lowStock.js";
import { attachmentOf, assertClean, enforceLimits } from "../attachments.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mayImport } from "../history.js";
// New supply entry: FSR-SUP-002 (part snapshot), 003 (client + date rules),
// 004 (available stock), 005 (normal supply), 006 (cross-client), 007 (borrow).
import Supply from "../../../models/Supply.js";
import User from "../../../models/User.js";
import Client from "../../../models/Client.js";
import Obligation from "../../../models/Obligation.js";
import SupplyLedger from "../../../models/SupplyLedger.js";
import { ITEM_TYPES, itemTypeOf } from "../../../models/itemTypes.js";
import { normalizeSerial, normalizeStockCode } from "../../../utils/normalize.js";
import { isPlainObject } from "../../../utils/scheduleValidation.js";
import {
  REQUEST_KINDS, MAX_LINES, fail, classifySupplyDate, noonUtc, needText, checkText, parseQuantity, normKey, stockLineErrors,
} from "../../../utils/supplyRules.js";
import { findClient, loadAllocationSource, inSession, insertOne, so, assertPostingPeriodOpen } from "../context.js";
import { isObjectIdString } from "../../../utils/normalize.js";
import { loadMachineSource } from "../machine.js";
import { ELIGIBLE } from "../../../utils/notify.js";
import { enqueue } from "../../../utils/outbox.js";
import { moveStock } from "../stock.js";
import { requireStockTransaction } from "../allocationContract.js";

const isAdminRole = (a) => a.role === "administrator" || a.role === "superadmin";
const has = (v) => typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null && v !== "";
const same = (a, b) => String(a ?? "") === String(b ?? "");
const eq = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

// FSR-SUP-002: a client-supplied description or identifier is only ever CHECKED
// against the Store part, never stored. A mismatch is refused, not "corrected".
const checkIdentity = (raw, item, label) => {
  const mismatch =
    (has(raw.itemType) && String(raw.itemType).trim().toLowerCase() !== itemTypeOf(item.itemType)) ||
    (has(raw.serialNumber) && normalizeSerial(raw.serialNumber) !== normalizeSerial(item.serialNumber)) ||
    (has(raw.goodsSupplied) && !eq(raw.goodsSupplied, item.machinePart)) ||
    (has(raw.partNumber) && normKey(raw.partNumber) !== normKey(item.partNumber)) ||
    (has(raw.stockCode) && normalizeStockCode(raw.stockCode) !== normalizeStockCode(item.stockCode));
  if (mismatch) {
    throw fail(422, "IDENTITY_MISMATCH", `${label}: the description or identifiers do not match the selected Store item (type, serial number, description or part number). Identity comes from the Store.`);
  }
};

export const supplyHandler = {
  kind: REQUEST_KINDS.SUPPLY,
  duplicate: (err) => err?.keyPattern?.replaces
    ? { code: "REPLACEMENT_EXISTS", message: "A replacement for this entry is already waiting or posted." }
    : { code: "DUPLICATE_REQUEST", message: "This supply was already submitted." },
  assertMayRequest(actor) { if (actor.role !== "superadmin" && !actor.permissions?.includes("supply")) throw fail(403,"SUPPLY_REQUIRED","Supply permission required."); },

  async submit(ctx, input, files) {
    const { actor } = ctx;
    if(input.imported && !mayImport(actor)) throw fail(403,"IMPORT_FORBIDDEN","Explicit Supply import permission required.");
    enforceLimits(files);
    const recipient = await findClient(input.clientId, ctx);
    if (!recipient) throw fail(422, "CLIENT_NOT_FOUND", "Choose the client receiving the supply.");
    if (recipient.isActive === false) throw fail(422, "RECIPIENT_INACTIVE", `${recipient.companyName} is not an active client, so it cannot receive a supply.`);

    const date = classifySupplyDate(input.supplyDate);
    if (!date.ok) throw fail(422, date.code, date.message);
    let backdateReason = "";
    if (date.needsBackdateEvidence) {
      backdateReason = needText(input.backdateReason, "Backdate reason", "BACKDATE_REASON_REQUIRED");
      if (!files.length) throw fail(422, "EVIDENCE_REQUIRED", "A supply dated more than 30 days ago needs source evidence: attach at least one file.");
    }

    const raws = input.lines;
    if (!Array.isArray(raws) || raws.length === 0) throw fail(422, "LINES_REQUIRED", "Add at least one line.");
    if (raws.length > MAX_LINES) throw fail(422, "TOO_MANY_LINES", `A supply can have at most ${MAX_LINES} lines.`);

    // Pass 1: everything that can be judged line by line. Every problem is collected, so the
    // person sees all failing lines at once and nothing is saved (FSR-SUP-039).
    const lines = [];
    const found = new Map(); // store row id -> row
    const lineErrors = [];
    for (let i = 0; i < raws.length; i++) {
      const label = `Line ${i + 1}`;
      const bad = (code, message) => lineErrors.push({ line: i, code, message: `${label}: ${message}` });
      const raw = raws[i];
      if (!isPlainObject(raw)) { bad("INVALID_LINE", "must be an object."); continue; }
      if (has(raw.itemType) && !ITEM_TYPES[String(raw.itemType).trim().toLowerCase()]) { bad("INVALID_ITEM_TYPE", "choose Part or Consumable."); continue; }
      const quantity = parseQuantity(raw.quantity);
      if (!quantity) { bad("INVALID_QUANTITY", "quantity must be a positive whole number."); continue; }
      const machineRequested = raw.sourceKind === "machine" || has(raw.machineAssignmentId);
      if (input.imported && !isAdminRole(actor) && (machineRequested || raw.sourceKind === "other_client" || has(raw.takenFromClientId))) {bad("IMPORT_BORROW_FORBIDDEN","Only Admins and Super Admins may import borrowing rows.");continue;}
      let machineSource = null;
      if (machineRequested) {
        if (!isAdminRole(actor)) throw fail(403, "MACHINE_BORROW_FORBIDDEN", "Only administrators and super admins can borrow from a machine.");
        try { machineSource = await loadMachineSource(ctx, raw.machineAssignmentId, { ownerRequired: true }); }
        catch (e) { if (!e.body) throw e; bad(e.body.code, e.body.message); continue; }
      }
      let source;
      try { source = machineSource ?? await loadAllocationSource(ctx, raw.storeAllocationId ?? raw.allocationId, raw.storeItemId); }
      catch(e) { if(!e.body) throw e; bad(e.body.code,e.body.message); continue; }
      const {item,allocation}=source;
      if(machineSource && (raw.storeAllocationId || raw.allocationId) && !same(raw.storeAllocationId ?? raw.allocationId,allocation._id)){bad("ALLOCATION_MISMATCH","Machine allocation does not match.");continue;}
      if (!item) { bad("PART_NOT_FOUND", `choose ${has(raw.itemType) && String(raw.itemType).toLowerCase() === "consumable" ? "a consumable" : "an item"} from the Store.`); continue; }
      try { checkIdentity(raw, item, label); } catch (e) { bad(e.body?.code ?? "IDENTITY_MISMATCH", e.body?.message?.replace(`${label}: `, "") ?? "does not match the Store."); continue; }

      let takenFrom = null;
      let transferNote = "";
      let impactAssessment = "";
      const sourceKind = machineSource ? "machine" : !allocation.ownerId ? "general_stock" : same(allocation.ownerId, recipient._id) ? "own_allocation" : "other_client";
      if(input.imported && sourceKind === "other_client" && !isAdminRole(actor)) {bad("IMPORT_BORROW_FORBIDDEN","Only Admins and Super Admins may import borrowing rows.");continue;}
      if (has(raw.sourceKind) && raw.sourceKind !== sourceKind) { bad("SOURCE_KIND_MISMATCH", "The selected source does not match this item."); continue; }
      if (machineSource) {
        if(same(machineSource.client._id,recipient._id)){bad("SAME_MACHINE_OWNER","Use a normal supply when the recipient owns the machine.");continue;}
        if (has(raw.takenFromClientId) || (has(raw.storeItemId) && !same(raw.storeItemId, item._id))) { bad("SOURCE_KIND_MISMATCH", "Choose only the assigned machine part."); continue; }
        const note = checkText(raw.transferNote, "Justification");
        const impact = checkText(raw.impactAssessment, "Impact assessment");
        if (!note.ok || !impact.ok) { bad(!note.ok ? "JUSTIFICATION_REQUIRED" : "IMPACT_REQUIRED", !note.ok ? note.message : impact.message); continue; }
        transferNote = note.value; impactAssessment = impact.value;
        takenFrom = machineSource.client;
      } else if (has(raw.takenFromClientId)) {
        if (!isAdminRole(actor)) throw fail(403, "CROSS_CLIENT_FORBIDDEN", "Only administrators and super admins can take stock from another client.");
        takenFrom = await findClient(String(raw.takenFromClientId), ctx);
        if (!takenFrom) { bad("SOURCE_CLIENT_NOT_FOUND", "the client the stock is taken from was not found."); continue; }
        if (same(takenFrom._id, recipient._id)) { bad("SAME_CLIENT", '"Taken from" must be a different client from the recipient.'); continue; }
        if (!same(allocation.ownerId, takenFrom._id)) { bad("WRONG_SOURCE_OWNER", `this item is not in ${takenFrom.companyName}'s allocation.`); continue; }
        const note = checkText(raw.transferNote, `${label}: justification`);
        if (!note.ok) { bad("JUSTIFICATION_REQUIRED", note.message.replace(`${label}: `, "")); continue; }
        transferNote = note.value;
      } else if (allocation.ownerId && !same(allocation.ownerId, recipient._id)) {
        bad("WRONG_SOURCE_OWNER", 'this item is another client\'s allocation. Use "Taken from" (administrators only) to supply it.');
        continue;
      }

      const balanceKey = String(machineSource?.assignment._id ?? allocation._id);
      if(found.has(balanceKey)){bad("DUPLICATE_LINE","Adjust the quantity on the first line for this item and source.");continue;}
      found.set(balanceKey, machineSource ? { quantity: machineSource.assignment.quantity, serialNumber: item.serialNumber } : {quantity:allocation.quantity,serialNumber:item.serialNumber});
      const type = itemTypeOf(item.itemType);
      lines.push({
        index: i, storeItem: item._id, storeAllocation: allocation._id, quantity,
        itemType: type, serialNumber: item.serialNumber,
        // consumables never carry a part number (FSR-SUP-035)
        partNumber: ITEM_TYPES[type].hasPartNumber ? item.partNumber ?? "" : "",
        stockCode: item.stockCode ?? "", goodsSupplied: item.machinePart, machine: item.machine ?? "",
        sourceKind, machineAssignment: machineSource?.assignment._id ?? null,
        sourceMachineId: machineSource?.machine._id ?? null, sourceMachineSerial: machineSource?.machine.serialNumber ?? "",
        impactAssessment, sourceOwner: machineSource?.client._id ?? allocation.ownerId ?? null, takenFrom: takenFrom?._id ?? null, transferNote, status: "pending",
      });
    }
    // Pass 2 (FSR-SUP-004, 039): the lines that are fine so far are checked against the balance
    // of their source row, adding up every line that draws on the same row.
    for (const e of stockLineErrors(lines.map(l => ({ ...l, storeItem: l.machineAssignment ?? l.storeAllocation })), found)) {
      lineErrors.push({ line: lines[e.line].index, code: e.code, available: e.available, message: `Line ${lines[e.line].index + 1}: ${e.message}` });
    }
    if (lineErrors.length) {
      lineErrors.sort((x, y) => x.line - y.line);
      throw fail(422, lineErrors[0].code, lineErrors.length === 1 ? lineErrors[0].message : `${lineErrors.length} lines need attention. Nothing was saved.`, { lineErrors });
    }

    // FSR-SUP-018: a replacement is linked to a fully reversed original, and only a
    // Super Admin (who may reverse) can log one.
    let correction = {};
    if (has(input.replacesId)) {
      if (actor.role !== "superadmin") throw fail(403, "SUPER_ADMIN_REQUIRED", "Only a Super Admin can log a replacement for a reversed entry.");
      const original = isObjectIdString(String(input.replacesId)) ? await inSession(Supply.findById(String(input.replacesId)).select("status replacedBy").lean(), ctx) : null;
      if (!original) throw fail(404, "NOT_FOUND", "The entry to replace was not found.");
      if (original.status !== "reversed" || original.replacedBy) throw fail(409, "NOT_REPLACEABLE", "Only a fully reversed entry that has no replacement yet can be replaced.");
      correction = { replaces: original._id, replacementActive: true };
    }

    if(ctx.preview) return {lines, recipient, date};
    if(input.imported && !ctx.session) throw fail(503,"TRANSACTION_REQUIRED","Imports require a transaction-enabled MongoDB instance.");
    const supply = await insertOne(Supply, {
      client: recipient._id, status: "pending_approval", supplyDate: noonUtc(date.key), supplyDateKey: date.key,
      backdateReason, user: actor.id,
      attachments: files.map(attachmentOf), importBatch: input.imported ? input.importBatch : null,
      lines: lines.map(({ index, ...line }) => line), ...correction,
    }, ctx);
    return {
      subject: supply._id,
      payload: { supplyId: supply._id, units: lines.reduce((n, l) => n + l.quantity, 0) },
      auditDetails: { client: recipient._id, supplyDate: date.key, lines: lines.length, crossClientLines: lines.filter((l) => l.takenFrom).length, replaces: correction.replaces },
    };
  },

  afterSubmit: (ctx, approval, plan) => Supply.updateOne({ _id: plan.subject }, { $set: { approval: approval._id } }, so(ctx)),

  // FSR-SUP-005: re-check everything, then post. Nothing here trusts the request-time check.
  async approve(ctx, approval) {
    requireStockTransaction(ctx);
    const supply = await inSession(Supply.findById(approval.subject), ctx);
    if (!supply || supply.status !== "pending_approval") throw fail(409, "NOT_PENDING", "This supply is no longer waiting for approval.");
    await assertClean(supply.attachments??[],path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../../../../uploads/supply"));
    const recipient = await inSession(Client.findById(supply.client).select("isActive companyName").lean(), ctx);
    if (!recipient || recipient.isActive === false) throw fail(409, "RECIPIENT_INACTIVE", "The recipient is no longer an active client.");
    await assertPostingPeriodOpen(ctx);

    const requester = await inSession(User.findById(approval.requestedBy).select("role permissions isApproved isActive"),ctx);
    if(!requester || !requester.isApproved || requester.isActive===false || (requester.role!=="superadmin" && !requester.permissions?.includes("supply"))) throw fail(403,"SUPPLY_REQUIRED","The requester no longer has permission to submit supplies.");
    if(supply.importBatch && !mayImport(requester)) throw fail(403,"IMPORT_FORBIDDEN","Importer permission was revoked.");
    if(supply.importBatch){
      const batch=await SupplyImportBatch.findOne({actor:supply.user,batchId:supply.importBatch}).session(ctx.session);
      if(!batch)throw fail(409,'IMPORT_BATCH_MISSING','Import batch is missing; review the import before posting.');
      const active=await SupplyImportBatch.updateOne({_id:batch._id,status:{$in:['processing','complete']}},{$inc:{postingFence:1}},so(ctx));
      if(!active.matchedCount)throw fail(409,'IMPORT_CANCELLED','Import cancellation has started. No stock was posted.');
    }
    if(supply.lines.some(l=>l.takenFrom||l.machineAssignment) && !isAdminRole(requester)) throw fail(403,"BORROW_FORBIDDEN","The requester no longer has permission to borrow.");
    const claimed = await Supply.findOneAndUpdate({ _id: supply._id, status: "pending_approval" }, { $set: { status: "posted", postedAt: ctx.postedAt } }, { new: true, ...so(ctx) });
    if (!claimed) throw fail(409, "NOT_PENDING", "This supply is no longer waiting for approval.");

    // FSR-SUP-018: approving a replacement links it to the original in the same transaction.
    if (supply.replaces) {
      const linked = await Supply.updateOne({ _id: supply.replaces, status: "reversed", replacedBy: null }, { $set: { replacedBy: supply._id } }, so(ctx));
      if (!linked.modifiedCount) throw fail(409, "NOT_REPLACEABLE", "The original entry can no longer be replaced.");
    }

    const patch = {};
    const movements = [];
    const obligations = [];
    const notices = [];
    const owners = new Map();
    for (const [i, line] of supply.lines.entries()) {
      await ctx.step(`supply_line:${i + 1}`); // named steps let the tests fail exactly one line (FSR-SUP-041)
      const machineSource = line.machineAssignment ? await loadMachineSource(ctx, line.machineAssignment, { ownerRequired: true }) : null;
      if (machineSource) {
        if(same(machineSource.client._id,supply.client))throw fail(409,"SAME_MACHINE_OWNER","Use a normal supply for the machine owner.");
        needText(line.impactAssessment, "Impact assessment", "IMPACT_REQUIRED");
        needText(line.transferNote, "Justification", "JUSTIFICATION_REQUIRED");
        if (!same(machineSource.assignment.client, line.sourceOwner) || !same(machineSource.machine._id, line.sourceMachineId) || !same(machineSource.machine.serialNumber, line.sourceMachineSerial) || !same(machineSource.item._id, line.storeItem)) throw fail(409, "MACHINE_CHANGED", "Source machine assignment changed.");
        const owner=String(machineSource.assignment.ownerUser);
        owners.set(owner,[...(owners.get(owner)??[]),`${line.quantity} × ${line.goodsSupplied} from machine ${line.sourceMachineSerial}`]);
      }
      if(line.takenFrom) needText(line.transferNote,"Justification","JUSTIFICATION_REQUIRED");
      const {item,allocation} = machineSource ?? await loadAllocationSource(ctx,line.storeAllocation,line.storeItem);
      if(!line.storeAllocation || !same(allocation._id,line.storeAllocation)) throw fail(409,"ALLOCATION_MISMATCH","Source allocation changed or requires migration.");
      const actualKind=machineSource?"machine":!allocation.ownerId?"general_stock":same(allocation.ownerId,supply.client)?"own_allocation":"other_client";
      if(actualKind!==line.sourceKind || !same(allocation.ownerId,line.sourceOwner) || ((actualKind==="other_client"||actualKind==="machine")?!same(line.takenFrom,allocation.ownerId):Boolean(line.takenFrom))) throw fail(409,"SOURCE_KIND_MISMATCH","Source ownership changed after request.");
      if (!item) throw fail(409, "PART_MISSING", `Line ${i + 1}: the part no longer exists in the Store.`);
      if (itemTypeOf(item.itemType) !== itemTypeOf(line.itemType) || item.serialNumber !== line.serialNumber || normKey(item.partNumber) !== normKey(line.partNumber) ||
          item.machinePart !== line.goodsSupplied || normalizeStockCode(item.stockCode) !== normalizeStockCode(line.stockCode) || (!machineSource && !same(allocation.ownerId, line.sourceOwner))) {
        throw fail(409, "PART_CHANGED", `Line ${i + 1}: the Store part was changed after this request. Submit the supply again.`);
      }
      const mv = await moveStock(ctx, {
        allocationId: line.storeAllocation, itemId: line.storeItem, machineAssignment: line.machineAssignment, delta: -line.quantity, kind: "supply_out", approval: approval._id,
        supply: supply._id, line: line._id, effectiveDate: supply.supplyDateKey,
      });
      movements.push(mv._id);
      let obligationId = null;
      if (line.takenFrom) {
        await ctx.step(`supply_owed:${i + 1}`);
        const serial = normalizeSerial(line.serialNumber);
        const ob = await insertOne(Obligation, {
          machineAssignment: line.machineAssignment, sourceMachineSerial: line.sourceMachineSerial, sourceClient: line.takenFrom, borrowerClient: supply.client, sourceItem: line.storeItem, sourceAllocation: line.storeAllocation, serialNumber: serial,
          itemType: itemTypeOf(line.itemType), partNumber: line.partNumber, goodsSupplied: line.goodsSupplied, quantity: line.quantity, outstanding: line.quantity,
          originalBorrowAt: ctx.postedAt, stockCode: line.stockCode, originSupply: supply._id, originLine: line._id, originApproval: approval._id,
        }, ctx);
        await insertOne(SupplyLedger, {
          machineAssignment: line.machineAssignment, sourceMachineSerial: line.sourceMachineSerial, client: line.takenFrom, serialNumber: serial, goodsSupplied: line.goodsSupplied, qtyChange: -line.quantity,
          sourceAllocation: line.storeAllocation, type: "borrowed_out", sourceKind: line.sourceKind, relatedSupply: supply._id, relatedLine: line._id, note: line.transferNote, createdBy: approval.requestedBy,
          obligation: ob._id, approval: approval._id, movements: [mv._id],
        }, ctx);
        obligationId = ob._id;
        obligations.push(ob._id);
      }
      patch[`lines.${i}.status`] = "posted";
      patch[`lines.${i}.postedAt`] = ctx.postedAt;
      patch[`lines.${i}.movement`] = mv._id;
      patch[`lines.${i}.obligation`] = obligationId;
    }
    await Supply.updateOne({ _id: supply._id }, { $set: patch }, so(ctx));
    if (obligations.length) {
      const admins = await inSession(User.find({ role: { $in: ["administrator","superadmin"] }, ...ELIGIBLE }).select("_id"), ctx);
      const payload = {type:"supply",event:"supply_borrow_posted",dedupeKey:supply._id,title:"Approved borrowing posted",message:id=>owners.has(id)?`Approved machine borrowing: ${owners.get(id).join("; ")}. Contact the Supply team for restoration.`:`Supply ${supply.refNo ?? supply._id} includes borrowing. Review the authorized supply records.`,link:"/supply",public:false};
      notices.push({recipients:[...admins.map(u=>String(u._id)),...owners.keys()],payload});
    }
    notices.push(...await lowStockNotices(ctx,movements,approval._id));
    const outboxId = await enqueue(notices, ctx);
    return { supplyId: supply._id, movements, obligations, outboxId };
  },

  // Used for a rejection by a different Super Admin and for a withdrawal by the requester.
  async reject(ctx, approval, { withdrawn = false, expired = false } = {}) {
    const next = expired ? "expired" : withdrawn ? "withdrawn" : "rejected";
    // a rejected or withdrawn replacement releases its link so another can be logged (FSR-SUP-018)
    const before = await Supply.findOneAndUpdate({ _id: approval.subject, status: "pending_approval" }, { $set: { status: next, replacementActive: false } }, { ...so(ctx) });
    if (!before) throw fail(409, "NOT_PENDING", "This supply is no longer waiting for approval.");
    if (ctx.undo) ctx.undo.push(() => Supply.collection.updateOne({ _id: before._id }, { $set: { status: "pending_approval", replacementActive: before.replacementActive ?? null } }));
    return null;
  },
};
