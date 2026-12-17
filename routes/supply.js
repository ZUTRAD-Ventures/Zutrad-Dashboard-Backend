import {retentionDate} from "../utils/supplyLifecyclePolicy.js";
import jwt from "jsonwebtoken";
import {createHash} from "node:crypto";
import {validateImport,publicPreview,confirmImport,batchReport,cancelImport} from "../services/supply/imports.js";
import SupplyImportBatch from "../models/SupplyImportBatch.js";
import {populateHistoryRows} from "../services/supply/populateRows.js";
import {mayReadSupply,wideScope,mayExport,mayImport,postedScope,historyScope,canReadEntry,filteredHistory,fullMatchingEntries,csvHistory,legacyDefaultEntries} from "../services/supply/history.js";
import {enforceLimits,inspectAttachment,attachmentOf,uploadErrorBody,removalBlocker} from "../services/supply/attachments.js";
import {storageKey,promote} from "../services/supply/stagingStore.js";
import {stageTimer} from "../services/supply/stageTimer.js";
import {importStorage,IMPORT_TOO_LARGE_TEXT,IMPORT_PACKAGE_LIMIT} from "../services/supply/importStorage.js";
import {acquireImportLock,mongoLockRepo} from "../services/supply/importLock.js";
import SupplyImportLock from "../models/SupplyImportLock.js";
import AuditLog from "../models/AuditLog.js";
import {runStockAtomic as runAtomic} from "../utils/atomic.js";
import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import PartAssignment from "../models/PartAssignment.js";
import StockAllocation from "../models/StockAllocation.js";
import {isMachineActive} from "../utils/assignmentRules.js";
import {assertAllocationIdentity,assertMachineIdentity} from "../services/supply/allocationContract.js";
import Supply from "../models/Supply.js";
import StoreItem, { canonicalMachine } from "../models/StoreItem.js";
import Client from "../models/Client.js";
import SupplyLedger from "../models/SupplyLedger.js";
import SupplyApproval from "../models/SupplyApproval.js";
import Obligation from "../models/Obligation.js";
import { isObjectIdString, withId } from "../utils/normalize.js";
import { verifyToken, requirePermission, requireAdmin, requireSuperAdmin, requireAnyPermission } from "../middleware/auth.js";
import { Abort } from "../utils/atomic.js";
import { sendFailure } from "../utils/httpErrors.js";
import { verifyFileContent } from "../utils/fileVerification.js";
import { REQUEST_KINDS, fail, sameCatalogItem } from "../utils/supplyRules.js";
import { ENTRY_STATUSES, UNPOSTED_STATUSES } from "../models/Supply.js";
import { itemTypeOf, itemTypeKeys } from "../models/itemTypes.js";
import { submitRequest, decideRequest, withdrawRequest } from "../services/supply/index.js";
import { ledgerView } from "../services/supply/ledgerView.js";
import { obligationStatus } from "../utils/supplyObligationRules.js";
import { getReminderSettings, updateReminderSettings } from "../services/supply/reminders.js";
import { listPeriods, createPeriod, closePeriod, requestReopen, decideReopen, lockPeriod } from "../services/supply/periods.js";
import { previewBatch, processQueuedBatches } from "../services/supply/handlers/bulkReversal.js";
import User from "../models/User.js";
import { ELIGIBLE } from "../utils/notify.js";
import { notifyApprovers, notifyRequester } from "../services/supply/notify.js";

const router = express.Router();

// ── resolve __dirname in ES modules ──────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

// ── upload directory -created at startup if missing ─────────────────────────
const UPLOAD_DIR = path.join(__dirname, "../../uploads/supply");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
// Private staging area (NFSR-SUP-003): uploads land here first and are never served from here.
export const STAGING_ROOT = path.join(__dirname, "../../uploads/supply-staging");
fs.mkdirSync(STAGING_ROOT, { recursive: true, mode: 0o700 });

// ── multer -disk storage with unique filenames to avoid collisions ───────────
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, STAGING_ROOT),
  // Generated key (UUID + allowlisted canonical extension): the client name never reaches the file system.
  filename:    (_req,  file, cb) => cb(null, storageKey(file.originalname)),
});

const MAX_UPLOAD_MB = 100;
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 }, // per file
  fileFilter: (_req, file, cb) => {
    const BLOCKED = /\.(exe|sh|bat|cmd|ps1|msi|dll|so)$/i;
    if (BLOCKED.test(file.originalname)) {
      return cb(new Error(`File type not allowed: ${file.originalname}`));
    }
    cb(null, true);
  },
});

// Removes one uploaded file. multer can hand back an entry WITHOUT a path (a file that was still arriving when the
// client dropped the connection); fs.unlink(undefined) throws synchronously inside a callback and used to crash the
// whole server (KNOWN_ISSUES #20). Never throws.
const removeUploaded = (f) => { try { if (f && typeof f.path === "string" && f.path) fs.unlink(f.path, () => {}); } catch { /* best effort */ } };

// ── handleUpload ───────────────────────────────────────────────────────────────
// Wraps multer so that ANY upload error (MulterError, blocked file type, file
// too large, etc.) is returned as a proper JSON 400 response instead of
// triggering Express's default HTML error page -which would cause the frontend
// to receive non-JSON and show "Server returned an unexpected response".
const handleUpload = (req, res, next) => {
  upload.array("files", 10)(req, res, (err) => {
    if (!err) return next();

    (req.files||[]).forEach(removeUploaded);
    // Log the real error server-side so it's easy to diagnose in the console.
    console.error("[supply upload error]", err.message);

    if (err instanceof multer.MulterError) {
      // the file-count / size limits share one wording with enforceLimits (FSR-SUP-026)
      const known = uploadErrorBody(err);
      if (known) return res.status(known.status).json(known.body);
      return res.status(400).json({
        message: `Upload error: ${err.message}`,
      });
    }

    // Custom fileFilter error or any other upload problem
    return res.status(400).json({ message: err.message || "File upload failed." });
  });
};

// ── verifyUploads (ASVS V5, cited by FSR-SUP-043) ─────────────────────────────
// The same content check the Reports module uses: the real type is read from the file's
// bytes and must agree with its extension (PDF, PNG, JPEG, DOCX, XLSX; macros refused).
// The browser's MIME type and the extension alone are never trusted. A refused file removes
// everything uploaded with the request. (The Reports malware scan is NOT applied here: it
// fails closed without a configured scanner and would block Supply; see the traceability doc.)
const verifyUploads = async (req, res, next) => {
  try {
    // KNOWN_ISSUES #36: per-stage timing of everything after the bytes arrived (logs only when slow or SUPPLY_STAGE_LOG=1)
    const timer = stageTimer(`${req.method} ${req.baseUrl||''}${req.path}`);
    req.stageTimer = timer;
    res.on("finish", () => timer.done());
    enforceLimits(req.files||[]);
    for(const file of req.files||[]) await inspectAttachment(file, timer);
    for(const file of req.files||[]) await promote(file, UPLOAD_DIR);   // verified + scanned -> evidence dir; only DB-referenced files are ever served
    timer.mark("promote");
    next();
  } catch (err) {
    (req.files || []).forEach(removeUploaded);
    if(err instanceof Abort)return res.status(err.status).json(err.body);
    sendFailure(res, err, "supply upload check");
  }
};

// ── helpers ───────────────────────────────────────────────────────────────────
const dropFiles = (req) => (req.files || []).forEach(removeUploaded);

// Turns a thrown Abort (a refused request with a code) into its JSON answer and
// anything unexpected into a safe message. Files uploaded for a refused request are removed.
const guarded = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    dropFiles(req);
    if (err instanceof Abort) return res.status(err.status).json(err.body);
    if(err?.code===11000&&err.keyPattern?.receiptReference)return res.status(409).json({code:"DUPLICATE_RECEIPT",message:"This receipt line has already been posted."});
    sendFailure(res, err, "supply");
  }
};

const actorOf = (req) => ({ id: req.userId, role: req.userRole, permissions: req.userPermissions });
const asList = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v !== "string" || !v.trim()) return null;
  try { const j = JSON.parse(v); return Array.isArray(j) ? j : null; } catch { return v.split(",").map((x) => x.trim()).filter(Boolean); }
};
// New clients send `lines`. Older callers send one flat part; it becomes a single line.
const linesOf = (body) => {
  const parsed = asList(body.lines);
  if (parsed) return parsed;
  if (body.lines === undefined && (body.storeItemId || body.serialNumber)) {
    const { storeItemId, storeAllocationId, itemType, serialNumber, goodsSupplied, quantity, takenFromClientId, transferNote } = body;
    return [{ storeItemId, storeAllocationId, itemType, serialNumber, goodsSupplied, quantity, takenFromClientId, transferNote }];
  }
  return null;
};

const populateSupply = (query) =>
  query
    .populate("user", "firstName surname")
    .populate({path:"approval",select:"status requestedBy decidedBy decidedAt refNo",populate:{path:"decidedBy",select:"firstName surname"}})
    .populate("client", "companyName")
    .populate("takenFrom", "companyName")
    .populate("lines.takenFrom", "companyName")
    .populate("storeItem", "machinePart serialNumber quantity")
    .populate("replaces", "refNo")
    .populate("replacedBy", "refNo");

// Entries saved before lines existed show as one posted line.
const legacyLine = (row) => [{
  _id: row._id, itemType: itemTypeOf(), stockCode: "", storeItem: row.storeItem?._id ?? row.storeItem ?? null, serialNumber: row.serialNumber ?? "", partNumber: row.partNumber ?? "",
  goodsSupplied: row.goodsSupplied ?? "", quantity: row.quantity ?? 0, takenFrom: row.takenFrom ?? null,
  transferNote: row.transferNote ?? "", status: "posted", legacy: true,
  sourceKind: row.legacyCutover?.sourceKind ?? "legacy_unknown", obligation: row.legacyCutover?.obligation ?? null,
}];

const DISPLAY_STATUS = { pending_approval: "Pending approval", rejected: "Rejected", withdrawn: "Cancelled", expired:"Expired", posted: "Posted", reversed: "Reversed" };

// The older flat fields (goodsSupplied, serialNumber, quantity, takenFrom) are still
// filled in, so screens that read them keep working. `quantity` counts only lines
// that are not reversed.
const serializeSupply = (row, pendingReversal = new Set()) => {
  const lines = row.lines?.length ? row.lines : legacyLine(row);
  const status = row.status ?? "posted";
  const live = lines.filter((l) => l.status !== "reversed");
  const partly = status === "posted" && live.length !== lines.length;
  return {
    ...row, id: row._id, status,
    attachments:(["withdrawn","expired","rejected"].includes(status)?[]:(row.attachments??[])).filter(f=>!f.removedAt).map(f=>({name:f.name,storedName:f.storedName,mimetype:f.mimetype,size:f.size,scanStatus:f.scanStatus??"pending"})),
    displayStatus: row.legacyCutover ? "Historical (read-only)" : partly ? "Partially Reversed" : DISPLAY_STATUS[status] ?? status,
    client: withId(row.client),
    // consumables show no part number, in the screen and in every export (FSR-SUP-035)
    lines: lines.map((l) => ({ ...l, sourceKind: l.sourceKind ?? (l.machineAssignment ? "machine" : l.takenFrom ? "other_client" : l.sourceOwner ? "own_allocation" : "general_stock"), itemType: itemTypeOf(l.itemType), partNumber: itemTypeOf(l.itemType) === "consumable" ? "" : l.partNumber ?? "", takenFrom: withId(l.takenFrom) })),
    goodsSupplied: lines.map((l) => l.goodsSupplied).join("; "),
    serialNumber: lines.map((l) => l.serialNumber).join(", "),
    quantity: live.reduce((n, l) => n + (l.quantity ?? 0), 0),
    takenFrom: withId(lines.find((l) => l.takenFrom)?.takenFrom ?? null),
    transferNote: lines.find((l) => l.transferNote)?.transferNote ?? "",
    hasPendingReversal: pendingReversal.has(String(row._id)),
  };
};

const STATUS_VALUES = ENTRY_STATUSES;
const statusFilter = (raw) => {
  if (raw === "all") return {};
  const wanted = String(raw ?? "posted").split(",").filter((x) => STATUS_VALUES.includes(x));
  const list = wanted.length ? wanted : ["posted"];
  // entries saved before approvals existed have no status and count as posted
  return list.includes("posted") ? { $or: [{ status: { $in: list } }, { status: { $exists: false } }] } : { status: { $in: list } };
};
// Pending, rejected and withdrawn entries are only for people who work with Supply.
// Everyone signed in still gets the posted entries, as before (the Dashboard reads them).
const mayWorkWithSupply = (req) => req.userRole === "superadmin" || (req.userPermissions ?? []).includes("supply");

const pendingReversalIds = async (ids) =>
  new Set((await SupplyApproval.find({ kind: REQUEST_KINDS.SUPPLY_REVERSAL, status: "pending", subject: { $in: ids } }).select("subject").lean()).map((a) => String(a.subject)));

// ── GET /supply -list supply entries, newest first ───────────────────────────
// ?status=posted (default, what older screens expect) | all | pending_approval,rejected,withdrawn,posted,reversed
// (?view=entries = all). Non-posted statuses need the Supply permission or an admin role.
const history = async(req,{legacy=false,fullEntries=false}={})=>{
  const actor=actorOf(req);if(!mayReadSupply(actor))throw fail(403,"SUPPLY_REQUIRED","Supply access required.");
  const filter=legacy&&req.query.status===undefined?postedScope(actor):historyScope(actor);
  const rows=await populateHistoryRows(await Supply.find(filter).sort({createdAt:-1,_id:-1}).lean()); // NFSR-SUP-004: batched lookups instead of 8 populate paths
  const pending=await pendingReversalIds(rows.map(r=>r._id));
  const entries=rows.filter(r=>canReadEntry(actor,r)).map(r=>serializeSupply(r,pending));
  const query=legacy?req.query:{...req.query,status:req.query.status??"posted,reversed"};
  return fullEntries?fullMatchingEntries(entries,query):filteredHistory(entries,query);
};
router.get("/",verifyToken,guarded(async(req,res)=>res.json(legacyDefaultEntries(await history(req,{legacy:true,fullEntries:true}),req.query))));
router.get("/history",verifyToken,guarded(async(req,res)=>{
  const entries=await history(req),size=[10,25,50,100].includes(Number(req.query.size))?Number(req.query.size):25;
  const page=Math.max(1,Math.floor(Number(req.query.page)||1)),total=entries.length,start=(page-1)*size;
  res.json({entries:entries.slice(start,start+size),page,size,total,matchingLines:entries.reduce((n,e)=>n+e.lines.length,0),from:total&&start<total?start+1:0,to:Math.min(start+size,total)});
}));
router.get("/export",verifyToken,guarded(async(req,res)=>{
  if(!mayExport(actorOf(req)))throw fail(403,"EXPORT_FORBIDDEN","Supply export permission required.");
  const format=req.query.format;if(!["csv","json"].includes(format))throw fail(400,"INVALID_FORMAT","Choose CSV or JSON.");
  const entries=await history(req,{fullEntries:format==="json"});const scope=wideScope(actorOf(req))?"Supply module":"Own records";
  await AuditLog.create({action:"supply.history.export",entity:"supply",entityId:"history",actor:req.userId,details:{scope,filters:req.query,format,entries:entries.length,lines:entries.reduce((n,e)=>n+e.lines.length,0)}});
  res.attachment(`supply-history.${format}`).type(format).send(format==="csv"?csvHistory(entries,scope):JSON.stringify({scope,entries}));
}));

// ── GET /supply/sources -what can be supplied, with the balance of each (FSR-SUP-004)
// ?clientId=<recipient>. General Stock and the recipient's own allocation for everyone;
// administrators also see other clients' allocations (for "Taken from").
router.get("/sources", verifyToken, requirePermission("supply"), guarded(async (req, res) => {
  const admin = req.userRole === "administrator" || req.userRole === "superadmin";
  const clientId = isObjectIdString(String(req.query.clientId ?? "")) ? String(req.query.clientId) : null;
  const owners = [null, ...(clientId ? [new mongoose.Types.ObjectId(clientId)] : [])];
  const filter = admin ? {} : {ownerId:{$in:owners}};
  const sources=[];
  const allocations=await StockAllocation.find({...filter,quantity:{$gt:0}}).populate('item').populate('ownerId','companyName isActive').lean();
  for(const a of allocations){
    const i=a.item,owner=a.ownerId;
    if(!i||(a.ownerType==='client'&&(!owner||owner.isActive===false)))continue;
    try{assertAllocationIdentity({...a,item:i._id,ownerId:owner?._id??null},i,i._id);}catch{continue;}
    if(req.query.itemType&&itemTypeOf(i.itemType)!==itemTypeOf(req.query.itemType))continue;
    sources.push({id:a._id,storeAllocationId:a._id,storeItemId:i._id,itemType:itemTypeOf(i.itemType),serialNumber:i.serialNumber,stockCode:i.stockCode??'',partNumber:itemTypeOf(i.itemType)==='consumable'?'':i.partNumber??'',goodsSupplied:i.machinePart,machine:canonicalMachine(i.machine),available:a.quantity,owner:owner?{id:owner._id,companyName:owner.companyName}:null,sourceKind:!owner?'general_stock':String(owner._id)===clientId?'own_allocation':'other_client'});
  }
  if(admin&&req.query.itemType!=='consumable'){
    const eligibleOwners=await User.find(ELIGIBLE).distinct('_id');
    const assignments=await PartAssignment.find({ownerUser:{$in:eligibleOwners},quantity:{$gt:0}}).populate('item').populate('allocation').populate('client','companyName machines isActive').lean();
    for(const a of assignments){
      const i=a.item,al=a.allocation,c=a.client,m=c?.machines?.find(m=>String(m._id)===String(a.machineId));
      if(!i||!al||!c||!m||!isMachineActive(m,c)||String(c._id)===clientId)continue;
      try{assertAllocationIdentity(al,i,i._id);assertMachineIdentity({...a,item:i._id,allocation:al._id,client:c._id},al,i,c,m);}catch{continue;}
      sources.push({id:a._id,storeItemId:i._id,storeAllocationId:al._id,machineAssignmentId:a._id,machineId:m._id,machineSerial:m.serialNumber,itemType:'part',serialNumber:i.serialNumber,stockCode:i.stockCode??'',partNumber:i.partNumber??'',goodsSupplied:i.machinePart,machine:canonicalMachine(i.machine),available:a.quantity,owner:{id:c._id,companyName:c.companyName},sourceKind:'machine'});
    }
  }
  sources.sort((a,b)=>a.serialNumber.localeCompare(b.serialNumber)||String(a.id).localeCompare(String(b.id)));
  res.json(sources);
}));

// ── GET /supply/files/:filename -download an attachment or evidence file ─────
// MUST be registered before /:id routes so Express doesn't treat "files" as an id.
router.get("/approvals/:id/evidence/:filename",verifyToken,guarded(async(req,res)=>{
  if(!isObjectIdString(req.params.id)||path.basename(req.params.filename)!==req.params.filename)throw fail(404,"NOT_FOUND","File not found.");
  const a=await SupplyApproval.findById(req.params.id).lean();if(!a||["withdrawn","expired"].includes(a.status)||!(req.userRole==="superadmin"||String(a.requestedBy)===String(req.userId))||!mayReadSupply(actorOf(req))&&!req.userPermissions?.includes("store"))throw fail(404,"NOT_FOUND","File not found.");
  const f=a.evidence.find(x=>x.storedName===req.params.filename&&x.scanStatus==="clean");if(!f)throw fail(404,"NOT_FOUND","File not found.");
  if(a.kind===REQUEST_KINDS.SUPPLY){const e=await Supply.findById(a.subject).lean();if(!e||!["pending_approval","posted","reversed"].includes(e.status)||!e.attachments.some(x=>x.storedName===f.storedName&&!x.removedAt&&x.scanStatus==="clean"))throw fail(404,"NOT_FOUND","File not found.");}
  if(!fs.existsSync(path.join(UPLOAD_DIR,f.storedName)))throw fail(404,"NOT_FOUND","File not found.");res.download(path.join(UPLOAD_DIR,f.storedName),f.name);
}));
router.get("/files/:filename",verifyToken,guarded(async(req,res)=>{
  const filename=req.params.filename;if(path.basename(filename)!==filename)throw fail(404,"NOT_FOUND","File not found.");
  const entry=await Supply.findOne({"attachments.storedName":filename}).lean();
  if(!entry||!canReadEntry(actorOf(req),entry)||!["posted","reversed"].includes(entry.status??"posted"))throw fail(404,"NOT_FOUND","File not found.");
  const file=entry.attachments.find(f=>f.storedName===filename&&!f.removedAt);
  if(!file||file.scanStatus!=="clean"||!fs.existsSync(path.join(UPLOAD_DIR,filename)))throw fail(404,"NOT_FOUND","No accessible clean file found.");
  res.download(path.join(UPLOAD_DIR,filename),file.name);
}));
router.post("/:id/attachments",verifyToken,requireAdmin,handleUpload,verifyUploads,guarded(async(req,res)=>{
  if(!isObjectIdString(req.params.id))throw fail(404,"NOT_FOUND","Entry not found.");
  if(!req.files?.length)throw fail(422,"FILES_REQUIRED","Select files.");
  await runAtomic(async(session)=>{
    if(!session)throw fail(503,"TRANSACTION_REQUIRED","Attachment management requires a database transaction.");
    const e=await Supply.findById(req.params.id).session(session).lean();if(!e||!canReadEntry(actorOf(req),e)||!["posted","reversed"].includes(e.status??"posted"))throw fail(404,"NOT_FOUND","Entry not found.");
    enforceLimits([...(e.attachments??[]).filter(f=>!f.removedAt),...req.files]);
    await Supply.collection.updateOne({_id:e._id},{$push:{attachments:{$each:req.files.map(attachmentOf)}}},{session});
    await AuditLog.create([{action:"supply.attachment.add",entity:"supply",entityId:String(e._id),actor:req.userId,details:{files:req.files.map(f=>f.filename)}}],{session});
  });res.json({message:"Attachments added."});
}));
// Removed evidence is never exposed by normal history or file routes. Super
// Admin can inspect and recover evidence for an audited investigation.
router.get("/:id/retained-evidence",verifyToken,requireSuperAdmin,guarded(async(req,res)=>{
 if(!isObjectIdString(req.params.id))throw fail(404,"NOT_FOUND","Entry not found.");
 const e=await Supply.findById(req.params.id).lean();if(!e)throw fail(404,"NOT_FOUND","Entry not found.");
 await AuditLog.create({action:'supply.evidence.list',entity:'supply',entityId:String(e._id),actor:req.userId});
 res.json((e.attachments??[]).filter(x=>x.removedAt).map(x=>({name:x.name,storedName:x.storedName,removedAt:x.removedAt,retentionUntil:x.retentionUntil??retentionDate(x.removedAt),removalReason:x.removalReason,legalHold:!!(e.evidenceHold||x.legalHold)})));
}));
router.put("/:id/evidence-hold",verifyToken,requireSuperAdmin,guarded(async(req,res)=>{
 if(!isObjectIdString(req.params.id))throw fail(404,'NOT_FOUND','Entry not found.');
 const reason=String(req.body?.reason??'').trim(),hold=req.body?.hold;
 if(typeof hold!=='boolean'||reason.length<3||reason.length>500)throw fail(422,'REASON_REQUIRED','A hold decision and reason are required.');
 await runAtomic(async(session)=>{
  const e=await Supply.findById(req.params.id).session(session).lean();if(!e||!['posted','reversed'].includes(e.status??'posted'))throw fail(404,'NOT_FOUND','Entry not found.');
  await Supply.collection.updateOne({_id:e._id},{$set:{evidenceHold:hold}},{session});
  await AuditLog.create([{action:'supply.evidence.hold',entity:'supply',entityId:String(e._id),actor:req.userId,details:{hold,reason,previous:!!e.evidenceHold}}],{session});
 });res.json({hold});
}));
router.post("/:id/retained-evidence/:filename/recover",verifyToken,requireSuperAdmin,guarded(async(req,res)=>{
 if(!isObjectIdString(req.params.id)||path.basename(req.params.filename)!==req.params.filename)throw fail(404,"NOT_FOUND","File not found.");
 const reason=String(req.body?.reason??'').trim();if(reason.length<3||reason.length>500)throw fail(422,'REASON_REQUIRED','Enter the reason for evidence recovery.');
 const e=await Supply.findById(req.params.id).lean(),file=e?.attachments?.find(x=>x.storedName===req.params.filename&&x.removedAt&&x.scanStatus==='clean');
 if(!file||!fs.existsSync(path.join(UPLOAD_DIR,file.storedName)))throw fail(404,'NOT_FOUND','Retained evidence unavailable.');
 await AuditLog.create({action:'supply.evidence.recover',entity:'supply',entityId:String(e._id),actor:req.userId,details:{file:file.storedName,reason}});
 res.download(path.join(UPLOAD_DIR,file.storedName),file.name);
}));
router.post("/:id/attachments/:filename/remove",verifyToken,requireSuperAdmin,guarded(async(req,res)=>{
  if(!isObjectIdString(req.params.id))throw fail(404,"NOT_FOUND","Entry not found.");
  const reason=String(req.body.reason??"").trim();if(req.body.confirmed!==true||reason.length<3||reason.length>500)throw fail(422,"REASON_REQUIRED","Confirm removal and enter a reason (3–500 characters).");
  await runAtomic(async(session)=>{
    if(!session)throw fail(503,"TRANSACTION_REQUIRED","Attachment management requires a database transaction.");
    const e=await Supply.findById(req.params.id).session(session).lean(),f=e?.attachments.find(f=>f.storedName===req.params.filename&&!f.removedAt);
    if(!f||!["posted","reversed"].includes(e.status??"posted"))throw fail(404,"NOT_FOUND","Attachment not found.");const blocked=removalBlocker(e,f);if(blocked)throw fail(409,blocked.code,blocked.message);
    await Supply.collection.updateOne({_id:e._id,"attachments.storedName":f.storedName},{$set:{"attachments.$.removedAt":new Date(),"attachments.$.removedBy":new mongoose.Types.ObjectId(req.userId),"attachments.$.removalReason":reason,"attachments.$.retentionUntil":retentionDate()}},{session});
    await AuditLog.create([{action:"supply.attachment.remove",entity:"supply",entityId:String(e._id),actor:req.userId,details:{file:f.storedName,reason,retentionUntil:retentionDate()}}],{session});
  });res.json({message:"Attachment hidden and retained as evidence."});
}));

// ── GET /supply/owed -what we currently owe other clients (unchanged) ────────
// Added up from the ledger. Readable with the "supply" OR "store" permission.
router.get("/owed", verifyToken, requireAnyPermission(["supply", "store"]), async (req, res) => {
  try {
    if(!["administrator","superadmin"].includes(req.userRole))return res.json([]);
    const rows = await SupplyLedger.aggregate([
      { $sort: { createdAt: 1 } }, // so $last is the most recent description
      {
        $group: {
          _id: { client: "$client", serialNumber: "$serialNumber", machineAssignment: { $ifNull: ["$machineAssignment", null] },sourceAllocation:{$ifNull:["$sourceAllocation",null]} },
          sourceMachineSerial: { $last: "$sourceMachineSerial" },
          total: { $sum: "$qtyChange" },
          goodsSupplied: { $last: "$goodsSupplied" },
          firstTakenAt: { $min: { $cond: [{ $eq: ["$type", "borrowed_out"] }, "$createdAt", new Date("9999-12-31")] } },
          latestMovementAt: { $max: "$createdAt" },
          lastTakenAt: { $max: { $cond: [{ $eq: ["$type", "borrowed_out"] }, "$createdAt", null] } },
        },
      },
      { $match: { total: { $lt: 0 } } },
      { $project: { _id: 0, client: "$_id.client", serialNumber: "$_id.serialNumber", machineAssignment: "$_id.machineAssignment",sourceAllocation:"$_id.sourceAllocation", sourceMachineSerial: 1, goodsSupplied: 1, firstTakenAt:1, latestMovementAt:1, lastTakenAt: 1, owed: { $multiply: ["$total", -1] } } },
      { $sort: { lastTakenAt: -1 } },
    ]);
    await Client.populate(rows, { path: "client", select: "companyName" });
    const items=await StoreItem.find({serialNumber:{$in:rows.map(r=>r.serialNumber)}}).select("serialNumber stockCode").lean();
    const codes=new Map(items.map(i=>[i.serialNumber,i.stockCode]));
    const aggregate=rows.filter(r=>r.client).map(r=>({...r,stockCode:codes.get(r.serialNumber)??"",client:withId(r.client.toObject?.()??r.client)}));
    if(req.query.detail === "obligations") {
      const obs=await Obligation.find({status:"open",outstanding:{$gt:0}}).populate("sourceClient","companyName").populate("sourceItem","stockCode").sort({createdAt:-1}).lean();
      const latest=await SupplyLedger.aggregate([{$match:{obligation:{$in:obs.map(o=>o._id)}}},{$group:{_id:"$obligation",latest:{$max:"$createdAt"}}}]);
      const dates=new Map(latest.map(x=>[String(x._id),x.latest]));
      const detailed=obs.map(o=>({owedToType:o.machineAssignment?"machine":"client",id:o._id,sourceAllocation:o.sourceAllocation,client:withId(o.sourceClient),machineAssignment:o.machineAssignment,sourceMachineSerial:o.sourceMachineSerial,serialNumber:o.serialNumber,stockCode:o.stockCode||o.sourceItem?.stockCode||"",goodsSupplied:o.goodsSupplied,owed:o.outstanding,firstTakenAt:o.originalBorrowAt||(o.legacy?null:o.createdAt),lastTakenAt:o.originalBorrowAt||(o.legacy?null:o.createdAt),latestMovementAt:dates.get(String(o._id))||o.originalBorrowAt||(o.legacy?null:o.createdAt),settlementStatus:obligationStatus(o)}));
      const group=r=>`${r.client?.id??r.client?._id}|${r.serialNumber}|${r.machineAssignment??""}|${r.sourceAllocation??""}`;
      const counts=new Map();for(const r of detailed)counts.set(group(r),(counts.get(group(r))??0)+r.owed);
      const unmigrated=aggregate.flatMap(r=>{const remaining=r.owed-(counts.get(group(r))??0);return remaining>0?[{...r,owed:remaining,settlementStatus:"Legacy — reconciliation needed"}]:[];});
      return res.json([...detailed,...unmigrated].map(r=>({...r,owedToType:r.machineAssignment?"machine":"client"})).filter(r=>!req.query.owedToType||r.owedToType===req.query.owedToType));
    }
    res.json(aggregate.map(r=>({...r,owedToType:r.machineAssignment?"machine":"client"})).filter(r=>!req.query.owedToType||r.owedToType===req.query.owedToType));
  } catch (err) {
    sendFailure(res, err, "supply owed");
  }
});

// ── GET /supply/obligations -open obligations and where a repayment could come from
router.get("/obligations", verifyToken, requireAdmin, requireAnyPermission(["supply","store"]), guarded(async (req, res) => {
  const rows = await Obligation.find(req.query.status === "all" ? {} : { status: "open", outstanding: { $gt: 0 } })
    .populate("sourceClient", "companyName").populate("borrowerClient", "companyName").sort({ createdAt: -1 }).lean();
  const owedRows = new Map((await StoreItem.find({ _id: { $in: rows.map((r) => r.sourceItem) } }).lean()).map((i) => [String(i._id), i]));
  const stock=[];
  if(rows.length){
    for(const a of await StockAllocation.find({quantity:{$gt:0}}).populate('item').populate('ownerId','isActive').lean()){
      const i=a.item,owner=a.ownerId;
      if(!i||(a.ownerType==='client'&&(!owner||owner.isActive===false)))continue;
      try{assertAllocationIdentity({...a,item:i._id,ownerId:owner?._id??null},i,i._id);}catch{continue;}
      stock.push({...i,allocationId:a._id,client:owner?._id??null,quantity:a.quantity});
    }
  }
  res.json(rows.map(r=>({...r,settlementStatus:obligationStatus(r),originalBorrowAt:r.originalBorrowAt??(r.legacy?null:r.createdAt),stockCode:r.stockCode||owedRows.get(String(r.sourceItem))?.stockCode||'',id:r._id,sourceClient:withId(r.sourceClient),borrowerClient:withId(r.borrowerClient),
    candidates:!r.sourceAllocation?[]:stock.filter(s=>sameCatalogItem(s,owedRows.get(String(r.sourceItem)))&&(r.machineAssignment||String(s.allocationId)!==String(r.sourceAllocation))&&(!r.machineAssignment||canonicalMachine(s.machine)===canonicalMachine(owedRows.get(String(r.sourceItem))?.machine))&&(!s.client||(r.borrowerClient&&String(s.client)===String(r.borrowerClient._id??r.borrowerClient))))
      .map(s=>({id:s.allocationId,storeAllocationId:s.allocationId,storeItemId:s._id,serialNumber:s.serialNumber,available:s.quantity,sourceKind:s.client?'borrower_stock':'general_stock'}))
  })));

}));

// ── GET /supply/settlements?obligationId= -repayments that can be reversed ───
router.get("/settlements", verifyToken, requireSuperAdmin, guarded(async (req, res) => {
  const filter = { type: "settled", obligation: { $ne: null } };
  if (isObjectIdString(String(req.query.obligationId ?? ""))) filter.obligation = req.query.obligationId;
  const rows = await SupplyLedger.find(filter).sort({ createdAt: -1, _id:-1 }).lean();
  const reversed = new Set((await SupplyLedger.find({ reverses: { $in: rows.map((r) => r._id) } }).select("reverses").lean()).map((r) => String(r.reverses)));
  res.json(rows.map((r) => ({ ...r, id: r._id, reversed: reversed.has(String(r._id)) })));
}));

// ── approvals queue ───────────────────────────────────────────────────────────
const summarize = async (rows) => {
  const supplyIds = rows.filter((r) => r.kind === "supply" || r.kind === "supply_reversal").map((r) => r.subject);
  const obIds = rows.filter((r) => ["repayment","write_off"].includes(r.kind)).map((r) => r.subject);
  const [supplies, obligations] = await Promise.all([
    supplyIds.length ? Supply.find({ _id: { $in: supplyIds } }).populate("client", "companyName").select("refNo client lines supplyDateKey backdateReason replaces").lean() : [],
    obIds.length ? Obligation.find({ _id: { $in: obIds } }).populate("sourceClient", "companyName").populate("borrowerClient", "companyName").lean() : [],
  ]);
  const sMap = new Map(supplies.map((s) => [String(s._id), s]));
  const oMap = new Map(obligations.map((o) => [String(o._id), o]));
  return rows.map((r) => {
    const s = sMap.get(String(r.subject));
    const o = oMap.get(String(r.subject));
    return {
      ...r, id: r._id,
      summary: s ? { refNo: s.refNo, recipient: s.client?.companyName, supplyDate: s.supplyDateKey, backdateReason: s.backdateReason,
          replaces: s.replaces ? true : false,
          lines: (s.lines ?? []).map((l) => ({ id: l._id, itemType: itemTypeOf(l.itemType), serialNumber: l.serialNumber, goodsSupplied: l.goodsSupplied, quantity: l.quantity, takenFrom: !!l.takenFrom, sourceKind: l.sourceKind, sourceMachineSerial: l.sourceMachineSerial, impactAssessment: l.impactAssessment, transferNote: l.transferNote, status: l.status })) }
        : o ? { refNo: o.refNo, owedTo: o.sourceMachineSerial ? `${o.sourceClient?.companyName} / machine ${o.sourceMachineSerial}` : o.sourceClient?.companyName, borrower: o.borrowerClient?.companyName, serialNumber: o.serialNumber, goodsSupplied: o.goodsSupplied, outstanding: o.outstanding }
        : null,
    };
  });
};

// Super Admins see every request; everyone else sees only their own.
router.get("/approvals", verifyToken, guarded(async (req, res) => {
  const filter = {};
  if(!mayReadSupply(actorOf(req))&&!req.userPermissions?.includes("store"))throw fail(403,"SUPPLY_REQUIRED","Supply or Store access required.");
  const status = String(req.query.status ?? "pending");
  if (status !== "all") filter.status = { $in: status.split(",").filter((s) => ["pending", "approved", "rejected", "withdrawn", "expired"].includes(s)) };
  if (typeof req.query.kind === "string" && Object.values(REQUEST_KINDS).includes(req.query.kind)) filter.kind = req.query.kind;
  if (req.userRole !== "superadmin") filter.requestedBy = req.userId;
  const rows = await SupplyApproval.find(filter).sort({ createdAt: -1, _id:-1 })
    .populate("requestedBy", "firstName surname").populate("decidedBy", "firstName surname").lean();
  res.json(await summarize(rows));
}));

const decide = (decision) => guarded(async (req, res) => {
  if (!isObjectIdString(req.params.id)) throw fail(400, "INVALID_ID", "Invalid request id.");
  const note = req.body?.note ?? req.body?.reason;
  const approval = await decideRequest(req.params.id, decision, note, actorOf(req));
  await notifyRequester(approval);
  res.json({ message: decision === "approve" ? (approval.kind === REQUEST_KINDS.BULK_REVERSAL ? "Batch approved; independent items are queued for processing." : "Approved and posted.") : "Rejected. Nothing was posted.", approval });
  // NFSR-SUP-008: start processing now instead of waiting up to a minute for the next scheduler tick (the tick still resumes anything left)
  if (decision === "approve" && approval.kind === REQUEST_KINDS.BULK_REVERSAL) setImmediate(() => processQueuedBatches().catch((e) => console.error("[supply batches]", e.message)));
});
router.post("/approvals/:id/approve", verifyToken, decide("approve"));
router.post("/approvals/:id/reject", verifyToken, decide("reject"));
// The requester takes their own pending request back (nothing had been posted).
router.post("/approvals/:id/withdraw", verifyToken, guarded(async (req, res) => {
  if (!isObjectIdString(req.params.id)) throw fail(400, "INVALID_ID", "Invalid request id.");
  const approval = await withdrawRequest(req.params.id, req.body?.note ?? req.body?.reason, actorOf(req));
  res.json({ message: "Withdrawn. Nothing was posted.", approval });
}));

// The same three actions by the entry's id, for callers that hold a Supply entry rather than
// its request (the Supply page). They resolve the entry's own pending "supply" request.
const viaEntry = (action) => guarded(async (req, res) => {
  if (!isObjectIdString(req.params.id)) throw fail(400, "INVALID_ID", "Invalid entry id.");
  const entry = await Supply.findById(req.params.id).select("approval status").lean();
  if (!entry?.approval) throw fail(404, "NOT_FOUND", "Entry not found, or it was never sent for approval.");
  const note = req.body?.note ?? req.body?.reason;
  if (action === "withdraw") {
    const approval = await withdrawRequest(entry.approval, note, actorOf(req));
    return res.json({ message: "Withdrawn. Nothing was posted.", approval });
  }
  const approval = await decideRequest(entry.approval, action, note, actorOf(req));
  await notifyRequester(approval);
  res.json({ message: action === "approve" ? "Approved and posted." : "Rejected. Nothing was posted.", approval });
});

// ── submitting requests ──────────────────────────────────────────────────────
// Every one of these only RECORDS a request. Stock and debt change when a different
// Super Admin approves it. A repeated submit with the same idempotencyKey returns
// the first request.
const submit = (kind, build) => guarded(async (req, res) => {
  const { approval, replayed } = await submitRequest(kind, build(req), actorOf(req), req.files || []);
  req.stageTimer?.mark("db-commit");
  if (replayed) dropFiles(req);
  else await notifyApprovers(approval);
  const extra = kind === REQUEST_KINDS.SUPPLY && approval.subject
    ? { supply: serializeSupply(await populateSupply(Supply.findById(approval.subject)).lean()) } : {};
  res.status(replayed ? 200 : 201).json({ message: "Sent for approval. Nothing changes until a different Super Admin approves.", approval, replayed, ...extra });
});

// Import uses transient disk staging. Preview never persists a supply or evidence link.
const importAccess=(req,res,next)=>mayImport(actorOf(req))?next():res.status(403).json({message:"Explicit Supply import permission required."});
// One import per user at a time (NFSR-SUP-017). Acquired before any bytes are read; released by runImport's
// finally (or on every early exit below). A crashed worker's lock expires by TTL.
const lockRepo=mongoLockRepo(SupplyImportLock);
const importExclusive=async(req,res,next)=>{
  try{req.importLock=await acquireImportLock(lockRepo,new mongoose.Types.ObjectId(String(req.userId)));next();}
  catch(e){if(e instanceof Abort)return res.status(e.status).json(e.body);sendFailure(res,e,"supply import lock");}
};
const releaseImport=req=>req.importLock?.release();
const importUpload=(req,res,next)=>{
  // 2 MB allowance for multipart framing; the exact 500 MB package limit is enforced while streaming.
  if(Number(req.headers["content-length"])>IMPORT_PACKAGE_LIMIT+2*1024*1024){releaseImport(req);return res.status(413).json({code:"IMPORT_TOO_LARGE",message:IMPORT_TOO_LARGE_TEXT});}
  req.importTemp=fs.mkdtempSync(path.join(STAGING_ROOT,"import-"));   // private staging, swept after <24 h even if the process dies
  const cleanup=()=>fs.rm(req.importTemp,{recursive:true,force:true},()=>{});
  res.on("finish",cleanup);res.on("close",cleanup);
  multer({storage:importStorage({dir:req.importTemp}),limits:{files:501,fields:5,fieldSize:1024}}).fields([{name:"sheet",maxCount:1},{name:"attachments",maxCount:500}])(req,res,err=>{
    if(err){releaseImport(req);return err.code==="IMPORT_TOO_LARGE"?res.status(413).json({code:"IMPORT_TOO_LARGE",message:IMPORT_TOO_LARGE_TEXT}):res.status(400).json({message:"Import upload exceeds file or field limits."});}
    const sheet=req.files?.sheet?.[0];
    if(!sheet||sheet.size>5*1024*1024){releaseImport(req);return res.status(422).json({message:"Spreadsheet maximum 5 MB; import package maximum 500 MB."});}next();
  });
};
// A confirmation must refer to the exact previously previewed payload. Revalidation
// still runs at confirmation because inventory and permissions can change.
const importDigest=async(req)=>{
  const files=[req.files.sheet[0],...(req.files.attachments??[])];
  const parts=[];
  for(const f of files){const h=createHash("sha256");for await(const chunk of fs.createReadStream(f.path))h.update(chunk);parts.push([f.originalname,h.digest("hex")]);}
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
};
const runImport=(confirm)=>async(req,res)=>{
  try{
    const batchId=req.body.batchId;
    if(typeof batchId!=="string"||!/^[a-zA-Z0-9_-]{8,80}$/.test(batchId))throw fail(422,"BATCH_ID","A valid batch ID is required.");
    const digest=await importDigest(req);
    if(confirm){const prior=await SupplyImportBatch.findOne({actor:req.userId,batchId});if(prior){
      if(prior.digest&&prior.digest!==digest)throw fail(409,'BATCH_PAYLOAD_CHANGED','Batch ID belongs to different files.');
      const report=await batchReport(prior);if(report.status!=='interrupted'){await releaseImport(req);return res.json(report);}
    }}
    if(confirm){let token;try{token=jwt.verify(req.body.previewToken,process.env.JWT_SECRET,{algorithms:["HS256"]});}catch{throw fail(409,"PREVIEW_REQUIRED","Preview the current files before confirming.");}
      if(token.purpose!=="supply-import"||token.actor!==String(req.userId)||token.batchId!==batchId||token.digest!==digest)throw fail(409,"PREVIEW_REQUIRED","The import files changed. Preview them again.");}
    const preview=await validateImport(req.files.sheet[0],req.files.attachments??[],req.importTemp,actorOf(req));
    const out=confirm?await confirmImport(preview,batchId,actorOf(req),req.body.acknowledged==="true",UPLOAD_DIR,digest):{...publicPreview(preview),previewToken:jwt.sign({purpose:"supply-import",actor:String(req.userId),batchId,digest},process.env.JWT_SECRET,{expiresIn:"30m"})};
    // Release BEFORE responding: a client that sends its next request as soon as it has this response must not hit our own lock (NFSR-SUP-017; found by the supply-additional DB suite).
    await releaseImport(req);res.json(out);
  }catch(e){await releaseImport(req);if(e instanceof Abort)return res.status(e.status).json(e.body);sendFailure(res,e,"supply import");}
  finally{await releaseImport(req);}
};
router.post("/import/preview",verifyToken,importAccess,importExclusive,importUpload,runImport(false));
router.post("/import/confirm",verifyToken,importAccess,importExclusive,importUpload,runImport(true));
router.get("/import/:batchId",verifyToken,importAccess,guarded(async(req,res)=>{const b=await SupplyImportBatch.findOne({actor:req.userId,batchId:req.params.batchId});if(!b)throw fail(404,"NOT_FOUND","Import batch not found.");res.json(await batchReport(b));}));
router.post("/import/:batchId/cancel",verifyToken,importAccess,guarded(async(req,res)=>{const b=await SupplyImportBatch.findOne({actor:req.userId,batchId:req.params.batchId});if(!b)throw fail(404,"NOT_FOUND","Import batch not found.");res.json(await cancelImport(b,actorOf(req)));}));
// The previous one-row JSON endpoint would bypass the mandatory preview and file limits.
router.post("/import",verifyToken,importAccess,(_req,res)=>res.status(410).json({message:"Use the grouped import preview and confirmation workflow."}));
router.get("/ledger",verifyToken,requireAdmin,requireAnyPermission(["supply","store"]),guarded(async(req,res)=>res.json(await ledgerView(req.query,actorOf(req)))));
// Accounting periods (FSR-SUP-003) - Super Admin only
router.get("/periods",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await listPeriods())));
router.post("/periods",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.status(201).json(await createPeriod(req.body,actorOf(req)))));
router.post("/periods/:id/close",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await closePeriod(req.params.id,actorOf(req)))));
router.post("/periods/:id/reopen-request",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await requestReopen(req.params.id,req.body,actorOf(req)))));
router.post("/periods/:id/reopen-approve",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await decideReopen(req.params.id,true,req.body,actorOf(req)))));
router.post("/periods/:id/reopen-reject",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await decideReopen(req.params.id,false,req.body,actorOf(req)))));
router.post("/periods/:id/lock",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await lockPeriod(req.params.id,actorOf(req)))));
router.get("/reminder-settings",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await getReminderSettings())));
router.put("/reminder-settings",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json(await updateReminderSettings(req.body,actorOf(req)))));
router.post("/owed/write-off",verifyToken,requireAdmin,handleUpload,verifyUploads,submit(REQUEST_KINDS.WRITE_OFF,req=>req.body));
router.post("/bulk-reversals/preview",verifyToken,requireSuperAdmin,guarded(async(req,res)=>res.json({items:await previewBatch({actor:actorOf(req)},req.body)})));
router.post("/bulk-reversals",verifyToken,requireSuperAdmin,handleUpload,verifyUploads,submit(REQUEST_KINDS.BULK_REVERSAL,req=>({...req.body,items:asList(req.body.items)})));
// POST /supply -new supply entry (lines + optional evidence files)
router.post("/", verifyToken, requirePermission("supply"), handleUpload, verifyUploads, submit(REQUEST_KINDS.SUPPLY, (req) => ({
  clientId: req.body.clientId, supplyDate: req.body.supplyDate, backdateReason: req.body.backdateReason,
  lines: linesOf(req.body), idempotencyKey: req.body.idempotencyKey,
  replacesId: req.body.replacesId ?? req.body.replaces, // FSR-SUP-018: link to a reversed original (Super Admin)
})));

// The same decisions by the entry's id (the Supply page holds entries, not requests).
router.post("/:id/approve", verifyToken, viaEntry("approve"));
router.post("/:id/reject", verifyToken, viaEntry("reject"));
router.post("/:id/withdraw", verifyToken, viaEntry("withdraw"));

// POST /supply/:id/reversals -propose reversing a posted entry or some of its lines (Super Admin)
router.post("/:id/reversals", verifyToken, requireSuperAdmin, handleUpload, verifyUploads, submit(REQUEST_KINDS.SUPPLY_REVERSAL, (req) => ({
  supplyId: req.params.id, lineIds: asList(req.body.lineIds), reasonType: req.body.reasonType, reason: req.body.reason,
  confirmed: req.body.confirmed, restoreStock: req.body.restoreStock, idempotencyKey: req.body.idempotencyKey,
})));

// POST /supply/owed/repay -propose a repayment against one obligation (Admin / Super Admin)
// Body: { obligationId, quantity, sourceKind, receiptRef? | sourceAllocationId?, note? } (+ files for a receipt)
router.post("/owed/repay", verifyToken, requireAdmin, handleUpload, verifyUploads, submit(REQUEST_KINDS.REPAYMENT, (req) => ({
  obligationId: req.body.obligationId, quantity: req.body.quantity, sourceKind: req.body.sourceKind,
  receiptRef: req.body.receiptRef, receiptMachineType:req.body.receiptMachineType, sourceAllocationId: req.body.sourceAllocationId, note: req.body.note, idempotencyKey: req.body.idempotencyKey,
})));

// POST /supply/settlements/:id/reversals -propose reversing a repayment (Super Admin)
router.post("/settlements/:id/reversals", verifyToken, requireSuperAdmin, handleUpload, verifyUploads, submit(REQUEST_KINDS.SETTLEMENT_REVERSAL, (req) => ({
  settlementId: req.params.id, reason: req.body.reason, confirmed: req.body.confirmed, idempotencyKey: req.body.idempotencyKey,
})));

// ── DELETE: only entries that never posted ──────────────────────────────────
// A posted entry must stay visible as "Reversed" (FSR-SUP-016) and a reversal needs a
// second approver, so posted entries are never deleted: use /reversals. What was refused
// or withdrawn never moved anything and may be cleared away by a Super Admin. A pending
// entry has a request waiting, so it has to be withdrawn or rejected first. The request
// and audit rows stay.
const deleteUnposted = async (ids) => {
  const entries = await Supply.find({ _id: { $in: ids } }).select("status attachments importBatch").lean();
  if (entries.some(e=>e.importBatch)) throw fail(409,"IMPORT_HISTORY_REQUIRED","Imported entry history must be retained; cancel or reverse through the authorized workflow.");
  if (entries.some((e) => !UNPOSTED_STATUSES.includes(e.status))) {
    throw fail(409, "DELETE_DISABLED", "Only rejected or withdrawn entries can be deleted. Reverse posted entries instead (Super Admin, with a reason, evidence and a second Super Admin's approval). Nothing was deleted.");
  }
  const { deletedCount } = await Supply.deleteMany({ _id: { $in: ids }, status: { $in: UNPOSTED_STATUSES } });
  // an attachment file is removed only when no other record (e.g. its request's evidence) still names it
  for (const { storedName } of entries.flatMap((e) => e.attachments ?? [])) {
    if (!storedName) continue;
    const stillUsed = await SupplyApproval.exists({ "evidence.storedName": storedName });
    if (!stillUsed) fs.unlink(path.join(UPLOAD_DIR, path.basename(storedName)), () => {});
  }
  return deletedCount;
};
router.delete("/:id", verifyToken, requireSuperAdmin, guarded(async (req, res) => {
  if (!isObjectIdString(req.params.id)) throw fail(404, "NOT_FOUND", "Entry not found.");
  if (!(await deleteUnposted([req.params.id]))) throw fail(404, "NOT_FOUND", "Entry not found.");
  res.json({ message: "Entry deleted." });
}));
router.post("/bulk-delete", verifyToken, requireSuperAdmin, guarded(async (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0) throw fail(400, "IDS_REQUIRED", "ids must be a non-empty array.");
  if (!ids.every((i) => typeof i === "string" && isObjectIdString(i))) throw fail(400, "INVALID_ID", "ids must be valid entry ids.");
  res.json({ message: `${await deleteUnposted(ids)} entries deleted.` });
}));

export const _populateSupplyForTests = populateSupply;
export default router;
