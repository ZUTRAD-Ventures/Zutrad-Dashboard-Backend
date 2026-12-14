// Checks that must always hold for the Supply module. Used by the tests and by
// scripts/check-supply-integrity.js (run it after a deploy or a migration).
import PartAssignment from "../models/PartAssignment.js";
import StockAllocation from "../models/StockAllocation.js";
import StoreItem from "../models/StoreItem.js";
import Obligation from "../models/Obligation.js";
import SupplyLedger from "../models/SupplyLedger.js";
import Supply from "../models/Supply.js";
import StockMovement from "../models/StockMovement.js";
import SupplyApproval from "../models/SupplyApproval.js";
import { MAX_LINES } from "./supplyRules.js";

export const checkSupplyIntegrity = async () => {
  const problems = [];
  for (const a of await PartAssignment.find({ quantity: { $lt: 0 } }).lean()) problems.push(`Machine assignment ${a._id} has negative stock.`);
  const assignments=await PartAssignment.find().lean();
  const totals=new Map();for(const a of assignments)totals.set(String(a.allocation),(totals.get(String(a.allocation))??0)+a.quantity);
  const allocations=await StockAllocation.find().lean();
  const byId=new Map(allocations.map(a=>[String(a._id),a]));
  for(const a of allocations){if(!Number.isSafeInteger(a.quantity)||a.quantity<0||!Number.isSafeInteger(a.assignedQuantity)||a.assignedQuantity<0)problems.push(`Allocation ${a._id}: invalid balance.`);if(a.assignedQuantity!==(totals.get(String(a._id))??0))problems.push(`Allocation ${a._id}: assigned total differs from assignment register.`);}
  for(const a of assignments){const al=byId.get(String(a.allocation));if(!al||String(al.item)!==String(a.item)||String(al.ownerId)!==String(a.client))problems.push(`Assignment ${a._id}: missing or mismatched allocation.`);}
  const negative = await StoreItem.find({ quantity: { $lt: 0 } }).select("serialNumber +quantity").lean();
  negative.forEach((i) => problems.push(`Legacy Store row ${i.serialNumber} has negative stock (${i.quantity}).`));

  // outstanding must equal minus the sum of this obligation's ledger rows
  const sums = new Map((await SupplyLedger.aggregate([
    { $match: { obligation: { $ne: null } } }, { $group: { _id: "$obligation", total: { $sum: "$qtyChange" } } },
  ])).map((r) => [String(r._id), r.total]));
  for (const ob of await Obligation.find({}).lean()) {
    if(!ob.sourceAllocation||!byId.has(String(ob.sourceAllocation)))problems.push(`Obligation ${ob._id}: missing source allocation.`);
    const expected = -(sums.get(String(ob._id)) ?? 0);
    if (ob.outstanding !== expected) problems.push(`Obligation ${ob.refNo ?? ob._id}: outstanding ${ob.outstanding} but the ledger says ${expected}.`);
    if (ob.outstanding < 0 || ob.outstanding > ob.quantity) problems.push(`Obligation ${ob.refNo ?? ob._id}: outstanding ${ob.outstanding} is outside 0..${ob.quantity}.`);
    if (ob.status === "settled" && ob.outstanding !== 0) problems.push(`Obligation ${ob.refNo ?? ob._id} is settled with ${ob.outstanding} outstanding.`);
  }
  // an open obligation must come from a posted borrow line
  for (const ob of await Obligation.find({ legacy: false, status: "open", originSupply: { $ne: null } }).lean()) {
    const s = await Supply.findOne({ _id: ob.originSupply, "lines._id": ob.originLine }, { "lines.$": 1 }).lean();
    if (!s || s.lines[0].status !== "posted") problems.push(`Obligation ${ob.refNo ?? ob._id} is open but its supply line is not posted.`);
  }

  // ── entry / line rules (FSR-SUP-018, 033, 035, 036, 041, 042) ──
  const moves = new Map((await StockMovement.aggregate([
    { $match: { kind: { $in: ["supply_out", "supply_reversal_in"] } } },
    { $group: { _id: { line: "$supplyLine", kind: "$kind" }, n: { $sum: 1 } } },
  ])).map((r) => [`${r._id.line}|${r._id.kind}`, r.n]));
  for (const s of await Supply.find({ "lines.0": { $exists: true } }).lean()) {
    const ref = s.refNo ?? s._id;
    if (s.lines.length > MAX_LINES) problems.push(`Supply ${ref} has ${s.lines.length} lines (maximum ${MAX_LINES}).`);
    const states = new Set(s.lines.map((l) => l.status));
    if (s.status === "pending_approval" && [...states].some((x) => x !== "pending")) problems.push(`Supply ${ref} is pending but has a line that is ${[...states].join("/")}.`);
    if (s.status === "posted" && states.has("pending")) problems.push(`Supply ${ref} is posted but has a pending line.`);
    if (s.status === "reversed" && [...states].some((x) => x !== "reversed")) problems.push(`Supply ${ref} is reversed but not every line is.`);
    const legacy = !s.approval; // saved before approvals existed: no linked movement to expect
    for (const l of s.lines) {
      if (l.itemType === "consumable" && l.partNumber) problems.push(`Supply ${ref}: consumable ${l.serialNumber} carries a part number.`);
      if (legacy) continue;
      const out = moves.get(`${l._id}|supply_out`) ?? 0;
      const back = moves.get(`${l._id}|supply_reversal_in`) ?? 0;
      const posted = l.status === "posted" || l.status === "reversed";
      if(posted&&!l.storeAllocation)problems.push(`Supply ${ref}: line ${l.serialNumber} has no allocation.`);
      if (posted && out !== 1) problems.push(`Supply ${ref}: line ${l.serialNumber} is ${l.status} but has ${out} stock-out movements (expected 1).`);
      if (!posted && out !== 0) problems.push(`Supply ${ref}: line ${l.serialNumber} is ${l.status} but has stock-out movements.`);
      if (back > 1 || (back === 1 && l.status !== "reversed")) problems.push(`Supply ${ref}: line ${l.serialNumber} has an unexpected stock-return movement.`);
      if (l.takenFrom && posted && !l.obligation) problems.push(`Supply ${ref}: borrowed line ${l.serialNumber} has no owed record.`);
    }
    if (s.replaces) {
      const orig = await Supply.findById(s.replaces).select("status replacedBy").lean();
      if (!orig || orig.status !== "reversed") problems.push(`Supply ${ref} replaces an entry that is not reversed.`);
      if (s.status === "posted" && String(orig?.replacedBy) !== String(s._id)) problems.push(`Supply ${ref} is posted but its original does not point back to it.`);
    }
  }
  // a pending supply entry must have exactly one waiting request, and no request may wait on nothing
  for (const a of await SupplyApproval.find({ status: "pending", kind: "supply" }).select("subject").lean()) {
    const s = await Supply.findById(a.subject).select("status").lean();
    if (!s) problems.push(`Request ${a._id} waits on a supply entry that no longer exists.`);
    else if (s.status !== "pending_approval") problems.push(`Request ${a._id} is pending but its entry is ${s.status}.`);
  }
  return problems;
};
