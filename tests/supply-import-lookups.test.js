// NFSR-SUP-018: batched lookups for import validation (no MongoDB needed; the store is injected).
import test from "node:test";
import assert from "node:assert/strict";
import { prefetchImportLookups } from "../services/supply/importLookups.js";

const oid = (n) => n.toString(16).padStart(24, "0");
const clientsDb = [{ _id: oid(1), companyName: "Alpha Ltd" }, { _id: oid(2), companyName: "Beta Foods" }];
const itemsDb = [{ _id: oid(10), serialNumber: "P-1", stockCode: "ST-1" }, { _id: oid(11), serialNumber: "DUP", stockCode: "ST-D1" }, { _id: oid(12), serialNumber: "dup", stockCode: "ST-D2" }];
const allocDb = [{ _id: oid(20), item: oid(10), ownerType: "general", ownerId: null }, { _id: oid(21), item: oid(10), ownerType: "client", ownerId: oid(1) }];
const assignDb = [{ _id: oid(30), allocation: oid(20), item: itemsDb[0] }];
const fakeStore = () => { const calls = []; return { calls, store: {
  clients: async (ids, names) => { calls.push("clients"); return clientsDb.filter((c) => ids.includes(c._id) || names.some((n) => n.toLowerCase() === c.companyName.toLowerCase())); },
  items: async (codes) => { calls.push("items"); return itemsDb.filter((i) => codes.some((c) => [i.serialNumber, i.stockCode].some((v) => v.toLowerCase() === c.toLowerCase()))); },
  allocations: async (ids) => { calls.push("allocations"); return allocDb.filter((a) => ids.includes(a.item)); },
  assignments: async (ids) => { calls.push("assignments"); return assignDb.filter((a) => ids.includes(a._id)); },
} }; };

test("500 rows need at most 4 queries (one per collection), not 500+", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ row: i + 2, recipient: i % 2 ? "alpha ltd" : "Beta Foods", source: i % 3 ? "general_stock" : "other_client", "taken from": "Alpha Ltd", "serial or stock code": i % 5 ? "p-1" : "ST-1" }));
  const { calls, store } = fakeStore();
  const L = await prefetchImportLookups(rows, store);
  assert.ok(calls.length <= 4, calls.join(","));
  assert.equal(L.stats.queries, calls.length);
  assert.equal(L.client("ALPHA LTD")._id, oid(1));
  assert.equal(L.client("  Beta Foods ")._id, oid(2));
});

test("lookup rules match the old per-row queries", async () => {
  const rows = [
    { recipient: oid(1), source: "own_allocation", "serial or stock code": "p-1" },
    { recipient: "Nobody", source: "other_client", "taken from": oid(2), "serial or stock code": "DUP" },
    { recipient: "Alpha Ltd", source: "machine", "taken from": oid(30), "serial or stock code": "P-1" },
  ];
  const { store } = fakeStore();
  const L = await prefetchImportLookups(rows, store);
  assert.equal(L.client(oid(1)).companyName, "Alpha Ltd", "client by id");
  assert.equal(L.client(oid(2)).companyName, "Beta Foods");
  assert.equal(L.client("Nobody"), null);
  assert.equal(L.client(""), null); assert.equal(L.client(undefined), null); assert.equal(L.client(42), null);
  assert.equal(L.items("p-1").length, 1, "case-insensitive serial");
  assert.equal(L.items("st-1").length, 1, "stock code");
  assert.equal(L.items("dup").length, 2, "ambiguous -> caller rejects (length !== 1)");
  assert.equal(L.items("zzz").length, 0);
  assert.equal(L.allocations(oid(10), "general", null).length, 1);
  assert.equal(L.allocations(oid(10), "client", oid(1))[0]._id, oid(21));
  assert.equal(L.allocations(oid(10), "client", oid(2)).length, 0);
  assert.equal(L.assignment(oid(30)).allocation, oid(20));
  assert.equal(L.assignment(oid(99)), null);
});

test("an empty sheet and rows without lookups cost no queries", async () => {
  const { calls, store } = fakeStore();
  const L = await prefetchImportLookups([], store);
  assert.equal(calls.length, 0); assert.equal(L.client("x"), null);
});

test("validateImport no longer queries per row (source)", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../services/supply/imports.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export async function validateImport"), src.indexOf("export const publicPreview"));
  for (const bad of ["findClient(", "StoreItem.find(", "StockAllocation.find(", "PartAssignment.findById("]) assert.ok(!body.includes(bad), `${bad} still in validateImport`);
  assert.ok(body.includes("prefetchImportLookups(rows)"));
});
