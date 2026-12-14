import dotenv from "dotenv";
import mongoose from "mongoose";
import connectDB from "../config/db.js";
import StoreItem from "../models/StoreItem.js";
import StockAllocation from "../models/StockAllocation.js";
import StockMovement from "../models/StockMovement.js";
import { normalizeStockCode } from "../utils/normalize.js";

dotenv.config();
const ownerKeyFor = (clientId) => clientId ? `client:${String(clientId)}` : "general";

// Idempotently moves the legacy StoreItem.quantity/client pair into one
// StockAllocation per legacy StoreItem. Existing item ids and serials remain
// unchanged. It does NOT guess stockCode values: the old schema had no stock
// code field, and partNumber is manufacturer metadata rather than a safe alias.
try {
  await connectDB();
  const cursor = StoreItem.collection.find({});
  let migrated = 0;
  let skipped = 0;
  let needsStockCodeReview = 0;
  let defaultedLegacyItemType = 0;

  for await (const legacy of cursor) {
    // The legacy Store module represented physical parts only; explicitly mark
    // those old records as Parts instead of letting the new required field stay
    // undefined after migration. This is a schema migration, not a user edit.
    const migrationSet = {};
    if (!legacy.itemType) {
      migrationSet.itemType = "Part";
      legacy.itemType = "Part";
      defaultedLegacyItemType++;
    }
    if (legacy.stockCode && !legacy.stockCodeKey) {
      migrationSet.stockCodeKey = normalizeStockCode(legacy.stockCode);
    }
    if (Object.keys(migrationSet).length) {
      await StoreItem.collection.updateOne({ _id: legacy._id }, { $set: migrationSet });
    }
    const hasLegacyBalance = legacy.quantity !== undefined || legacy.client !== undefined;
    if (!legacy.stockCode) needsStockCodeReview++;
    const existing = await StockAllocation.findOne({ item: legacy._id }).lean();
    if (existing) {
      // Recover safely if an earlier migration run created the allocation but
      // stopped before its corresponding opening movement was written.
      const hasOpeningMovement = await StockMovement.exists({ item: legacy._id, movementType: "migration_opening" });
      if (hasLegacyBalance && !hasOpeningMovement) {
        const quantity = Number.isSafeInteger(legacy.quantity) && legacy.quantity >= 0 ? legacy.quantity : 0;
        await StockMovement.create({
          item: legacy._id,
          allocation: existing._id,
          ownerType: existing.ownerType,
          ownerId: existing.ownerId,
          movementType: "migration_opening",
          quantityChange: quantity,
          balanceBefore: 0,
          balanceAfter: quantity,
          reason: "Backfilled from the pre-allocation Store record",
          systemCreated: true,
        });
      }
      skipped++;
      continue;
    }
    if (!hasLegacyBalance) { skipped++; continue; }
    const ownerId = legacy.client ?? null;
    const quantity = Number.isSafeInteger(legacy.quantity) && legacy.quantity >= 0 ? legacy.quantity : 0;
    const allocation = await StockAllocation.create({
      item: legacy._id,
      ownerType: ownerId ? "client" : "general",
      ownerId,
      ownerKey: ownerKeyFor(ownerId),
      quantity,
    });
    await StockMovement.create({
      item: legacy._id,
      allocation: allocation._id,
      ownerType: allocation.ownerType,
      ownerId: allocation.ownerId,
      movementType: "migration_opening",
      quantityChange: quantity,
      balanceBefore: 0,
      balanceAfter: quantity,
      reason: "Backfilled from the pre-allocation Store record",
      systemCreated: true,
    });
    migrated++;
  }

  console.log(JSON.stringify({ migrated, skipped, needsStockCodeReview, defaultedLegacyItemType }, null, 2));
  console.log("Legacy serial numbers and item ids were preserved. Assign real stock codes through the Store metadata workflow; do not copy manufacturer part numbers unless confirmed to be stock codes.");
} catch (err) {
  console.error("Store allocation migration failed:", err);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect().catch(() => {});
}
