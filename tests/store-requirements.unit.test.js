import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { normalizeStockCode, normalizeSerial } from "../utils/normalize.js";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import StockOperationRequest from "../models/StockOperationRequest.js";

const oid = () => new mongoose.Types.ObjectId();
const validItem = (overrides = {}) => new StoreItem({
  itemType: "Part",
  refNo: "ST-0001",
  stockCode: " sc-100 ",
  serialNumber: "MC-0100",
  partNumber: "MP-100",
  machinePart: "Ribbon assembly",
  machine: "Macsa ID",
  // FSR-STO-057: a Part must carry Main or Spare (no silent default); consumables carry none.
  ...(overrides.itemType === "Consumable" ? {} : { classification: "Main" }),
  ...overrides,
});

test("stock code normalization trims, Unicode-normalizes, and case-folds", () => {
  assert.equal(normalizeStockCode("  ｓｃ-100 "), "SC-100");
  assert.equal(normalizeSerial(" ss-010 "), "SS-010");
});

test("new inventory items require an explicit Part or Consumable type", async () => {
  const item = validItem({ itemType: undefined });
  const error = item.validateSync();
  assert.ok(error?.errors?.itemType, "itemType is a required field");
});

test("Part items accept manufacturer part numbers and derive normalized stock keys", async () => {
  const item = validItem();
  await item.validate();
  assert.equal(item.stockCodeKey, "SC-100");
});

test("Consumables reject manufacturer part numbers", () => {
  const item = validItem({ itemType: "Consumable", partNumber: "MP-100" });
  const error = item.validateSync();
  assert.ok(error?.errors?.partNumber);
});

test("Consumable without manufacturer part number validates", () => {
  const item = validItem({ itemType: "Consumable", partNumber: "" });
  assert.equal(item.validateSync(), undefined);
});

test("owner allocations enforce consistent General Stock and client ownership", async () => {
  const item = oid();
  await new StockAllocation({ item, ownerType: "general", ownerId: null, ownerKey: "general", quantity: 0 }).validate();
  const badGeneral = new StockAllocation({ item, ownerType: "general", ownerId: oid(), ownerKey: "general", quantity: 0 });
  await assert.rejects(badGeneral.validate(), (error) => Boolean(error.errors?.ownerId));
  const clientId = oid();
  await new StockAllocation({ item, ownerType: "client", ownerId: clientId, ownerKey: `client:${clientId}`, quantity: 1 }).validate();
  const badClient = new StockAllocation({ item, ownerType: "client", ownerId: clientId, ownerKey: "client:wrong", quantity: 1 });
  await assert.rejects(badClient.validate(), (error) => Boolean(error.errors?.ownerKey));
});

test("allocation quantities must be non-negative integers", () => {
  const allocation = new StockAllocation({ item: oid(), ownerType: "general", ownerKey: "general", quantity: 1.5 });
  assert.ok(allocation.validateSync()?.errors?.quantity);
});

test("stock movements balance arithmetically and cannot leave negative balance", async () => {
  const good = new StockMovement({
    item: oid(), allocation: oid(), ownerType: "general", movementType: "opening",
    quantityChange: 5, balanceBefore: 0, balanceAfter: 5,
  });
  await good.validate();
  const inconsistent = new StockMovement({
    item: oid(), allocation: oid(), ownerType: "general", movementType: "adjustment",
    quantityChange: -2, balanceBefore: 5, balanceAfter: 4,
  });
  await assert.rejects(inconsistent.validate(), (error) => Boolean(error.errors?.balanceAfter));
  const negative = new StockMovement({
    item: oid(), allocation: oid(), ownerType: "general", movementType: "adjustment",
    quantityChange: -2, balanceBefore: 1, balanceAfter: -1,
  });
  await assert.rejects(negative.validate(), (error) => Boolean(error.errors?.balanceAfter));
});

test("operation requests require a reason and integer quantity", () => {
  const base = { type: "adjustment", item: oid(), allocation: oid(), quantity: -1, reason: "Count discrepancy", requestedBy: oid() };
  assert.equal(new StockOperationRequest(base).validateSync(), undefined);
  const bad = new StockOperationRequest({ ...base, quantity: 1.5, reason: "x" });
  const error = bad.validateSync();
  assert.ok(error?.errors?.reason);
  assert.ok(error?.errors?.quantity);
});

test("system serial and item type are immutable; stock code has a unique normalized-key index", () => {
  assert.equal(StoreItem.schema.path("itemType").options.immutable, true);
  assert.equal(StoreItem.schema.path("serialNumber").options.immutable, true);
  assert.equal(StoreItem.schema.indexes().some(([keys, options]) => keys.stockCodeKey === 1 && options.unique === true), true);
});

test("new Store items require a canonical serial matching their machine prefix", async () => {
  const valid = validItem({ serialNumber: "MC-0042" });
  assert.equal(valid.validateSync(), undefined);
  const wrongPrefix = validItem({ serialNumber: "BC-0042" });
  assert.ok(wrongPrefix.validateSync()?.errors?.serialNumber);
  const nonCanonical = validItem({ serialNumber: "MC-42" });
  assert.ok(nonCanonical.validateSync()?.errors?.serialNumber);
});
