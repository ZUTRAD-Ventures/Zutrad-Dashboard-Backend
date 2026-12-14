// Filtering, stable sorting, paging and summary cards for the Store list
// (FSR-STO-012, 013, 014, 070, 071). One implementation serves the list screen
// AND the CSV export, so "export matches the filter" holds by construction.
// Pure: takes serialized rows (see routes/store.js serializeRow) and returns data.
import { DEFAULT_PAGE_SIZE, PAGE_SIZES } from "../config/storePolicy.js";
import { catalogKey } from "./machineCatalog.js";

const norm = (v) => String(v ?? "").normalize("NFKC").toLowerCase();

// The fields the Search box looks in (FSR-STO-012). Item type and machine name are
// kept from the previous screen; they only widen the match, never narrow it.
export const SEARCH_FIELDS = Object.freeze([
  (r) => r.stockCode, (r) => r.serialNumber, (r) => r.partNumber, (r) => r.machinePart,
  (r) => r.clientName, (r) => r.assignedMachineText, (r) => r.itemType, (r) => r.machine,
]);

export const SORT_FIELDS = Object.freeze({
  stockCode: (r) => norm(r.stockCode), serialNumber: (r) => norm(r.serialNumber),
  description: (r) => norm(r.machinePart), machine: (r) => norm(r.machine), itemType: (r) => norm(r.itemType),
  classification: (r) => norm(r.classification), clientName: (r) => norm(r.clientName),
  quantity: (r) => Number(r.quantity) || 0, updatedAt: (r) => new Date(r.updatedAt ?? 0).getTime(),
  createdAt: (r) => new Date(r.createdAt ?? 0).getTime(),
});

const asBool = (v) => v === true || v === "true" || v === "1" || v === 1;

export const parseListParams = (query = {}) => {
  const pageSize = PAGE_SIZES.includes(Number(query.pageSize)) ? Number(query.pageSize) : DEFAULT_PAGE_SIZE;
  const page = Number.isInteger(Number(query.page)) && Number(query.page) >= 1 ? Number(query.page) : 1;
  const sort = Object.hasOwn(SORT_FIELDS, query.sort) ? query.sort : "createdAt";
  return {
    tab: typeof query.tab === "string" && query.tab && query.tab.toLowerCase() !== "all" ? query.tab : "all",
    q: typeof query.q === "string" ? query.q.trim() : "",
    itemType: query.itemType === "Part" || query.itemType === "Consumable" ? query.itemType : "",
    classification: query.classification === "Main" || query.classification === "Spare" ? query.classification : "",
    lowStockOnly: asBool(query.lowStock), owedOnly: asBool(query.owedOnly),
    status: query.status === "archived" ? "archived" : "active",
    sort, dir: query.dir === "asc" ? "asc" : "desc", page, pageSize,
  };
};

// ctx.resolveTab(tabValue) -> category id string or null (unknown tab matches nothing)
export const filterRows = (rows, params, ctx = {}) => {
  const q = norm(params.q);
  const exactConsumable = !!q && rows.some(r => r.itemType === "Consumable" && norm(r.serialNumber) === q);
  const tabId = params.tab === "all" ? null : (ctx.resolveTab ? ctx.resolveTab(params.tab) : params.tab);
  return rows.filter((row) => {
    if (tabId !== null && String(row.machineCategory ?? catalogKey(row.machine)) !== String(tabId)) return false;
    if (params.itemType && row.itemType !== params.itemType) return false;
    // FSR-STO-071: the classification filter is for parts; consumables have no value, so they drop out.
    if (params.classification && row.classification !== params.classification) return false;
    if (params.lowStockOnly && !row.lowStock) return false;
    if (params.owedOnly && !((ctx.owedByAllocation ? (ctx.owedByAllocation.get(String(row.allocationId))??0) : (ctx.owedBySerial?.get(row.serialNumber) ?? 0)) > 0)) return false;
    if (exactConsumable && !(row.itemType === "Consumable" && norm(row.serialNumber) === q)) return false;
    if (q && !SEARCH_FIELDS.some((get) => norm(get(row)).includes(q))) return false;
    return true;
  });
};

// Stable: ties always fall back to the unique row id, so a row can never appear on
// two pages (or none) while the data is unchanged (FSR-STO-013).
export const sortRows = (rows, sort, dir) => {
  const key = SORT_FIELDS[sort] ?? SORT_FIELDS.createdAt;
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const ka = key(a), kb = key(b);
    if (ka < kb) return -1 * sign;
    if (ka > kb) return 1 * sign;
    const ia = String(a.id), ib = String(b.id);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });
};

export const pageRows = (rows, page, pageSize) => {
  const total = rows.length;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, lastPage);
  const start = (current - 1) * pageSize;
  const slice = rows.slice(start, start + pageSize);
  return { rows: slice, total, page: current, pageSize, pageCount: lastPage, rangeStart: total ? start + 1 : 0, rangeEnd: start + slice.length };
};

// FSR-STO-014: over ALL filtered rows, never just the visible page; split by item type.
export const summarize = (rows, ctx = {}) => {
  const blank = () => ({ distinctItems: 0, unitsOnHand: 0, assignedUnits: 0, lowStockAllocations: 0, owedUnits: 0 });
  const out = { Part: blank(), Consumable: blank(), total: blank() };
  const seen = { Part: new Set(), Consumable: new Set(), total: new Set() };
  const owedSeen = new Set();
  for (const row of rows) {
    const t = row.itemType === "Consumable" ? "Consumable" : "Part";
    for (const bucket of [t, "total"]) {
      if (!seen[bucket].has(String(row.itemId))) { seen[bucket].add(String(row.itemId)); out[bucket].distinctItems += 1; }
      out[bucket].unitsOnHand += Number(row.quantity) || 0;
      out[bucket].assignedUnits += Number(row.assignedQuantity) || 0;
      if (row.lowStock) out[bucket].lowStockAllocations += 1;
    }
    if(ctx.owedByAllocation){const owed=ctx.owedByAllocation.get(String(row.allocationId))??0;out[t].owedUnits+=owed;out.total.owedUnits+=owed;}
    else if (ctx.owedBySerial && !owedSeen.has(row.serialNumber)) {
      owedSeen.add(row.serialNumber);
      const owed = ctx.owedBySerial.get(row.serialNumber) ?? 0;
      out[t].owedUnits += owed; out.total.owedUnits += owed;
    }
  }
  return out;
};

// Exact consumable serial identifies ONE catalog record. The original owner rows
// remain available in details and allocation selection. Never collapse a broad search.
export function exactConsumableView(rows, q, matching) {
  const key=norm(q).trim();
  if(!key || !rows.some(r=>r.itemType==='Consumable'&&norm(r.serialNumber)===key))return matching;
  const groups=new Map();
  for(const r of matching.filter(r=>r.itemType==='Consumable'&&norm(r.serialNumber)===key)){
    const id=String(r.itemId);if(!groups.has(id))groups.set(id,[]);groups.get(id).push(r);
  }
  return [...groups.values()].map(group=>{
    if(group.length===1)return group[0];
    const first=group[0];return {...first,id:first.itemId,_id:first.itemId,allocationId:null,ownerId:null,clientName:group.map(r=>r.clientName||"General stock").join("; "),quantity:group.reduce((n,r)=>n+Number(r.quantity||0),0),assignedQuantity:group.reduce((n,r)=>n+Number(r.assignedQuantity||0),0),owedQty:group.reduce((n,r)=>n+Number(r.owedQty||0),0),lowStock:group.some(r=>r.lowStock),lowStockLabel:'Allocation low stock',assignedMachineText:group.map(r=>r.assignedMachineText).filter(Boolean).join('; '),allocations:group,catalogSearch:true};
  });
}
export const runListQuery = (rows, query, ctx = {}) => {
  const params = parseListParams(query);
  const filtered = filterRows(rows, params, ctx);
  const sorted = sortRows(exactConsumableView(rows,params.q,filtered), params.sort, params.dir);
  return { params, filtered: sorted, ...pageRows(sorted, params.page, params.pageSize), summary: summarize(filtered, ctx) };
};
