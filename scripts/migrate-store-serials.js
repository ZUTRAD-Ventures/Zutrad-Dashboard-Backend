// One-off migration for FSR-STO-037..046: bring EXISTING Store records onto the
// PREFIX-NNNN serial scheme.
//
//   node scripts/migrate-store-serials.js            # dry run: prints what would change, writes a CSV
//   node scripts/migrate-store-serials.js --apply    # does it
//   node scripts/migrate-store-serials.js --reserve-only   # no renumbering: only registers serials that already conform,
//                                                          # so they stay protected if their record is later deleted
//
// What it does, oldest record first:
//   1. A record whose serial is already PREFIX-NNNN with its machine's prefix is
//      kept as it is; its serial is only registered as permanently reserved.
//   2. Any other record is RENUMBERED: it gets the next serial for its machine,
//      the old value is kept in `legacySerialNumber`, and the same change is made
//      on every Supply entry and owed-ledger row that used the old serial, so
//      stock and "owed" figures stay linked to the same record.
// This is the only code that ever changes an issued serial. Renumbering existing
// data is a business decision (see docs/FSR-STO-serials.md, open question 1):
// do not run it with --apply until it has been approved, and take a backup first.
// Safe to run more than once. The CSV (old serial -> new serial) is written next
// to where you run it, so printed labels / documents can be reconciled.
import fs from "node:fs";
import mongoose from "mongoose";
import connectDB from "../config/db.js";
import StoreItem from "../models/StoreItem.js";
import { allocateSerials, reserveSerials } from "../utils/serial.js";
import { parseSerial, prefixForMachine } from "../utils/serialFormat.js";

// SUPERSEDED by scripts/migrate-store-fsr.js. FSR-STO-051 says legacy serials must
// NOT be silently renumbered, so the renumbering path (--apply) is closed. The dry
// run and --reserve-only (which never change a serial) still work.
if (process.argv.includes("--apply")) {
  console.error("Refused: renumbering legacy serials conflicts with FSR-STO-051. Use `npm run migrate:store-fsr` (preview first, then --apply): it keeps every legacy serial, seeds the sequences, and lists discrepancies for Super Admin resolution.");
  process.exit(2);
}
const RESERVE_ONLY = process.argv.includes("--reserve-only");
const APPLY = process.argv.includes("--apply") || RESERVE_ONLY;
const up = (v) => String(v ?? "").trim().toUpperCase();

const main = async () => {
  await connectDB();
  const store = mongoose.connection.collection("storeitems");
  const supplies = mongoose.connection.collection("supplies");
  const ledger = mongoose.connection.collection("supplyledgers");
  const reservations = mongoose.connection.collection("serialreservations");

  const items = await store.find({}).sort({ createdAt: 1, _id: 1 }).toArray();
  console.log(`${APPLY ? "APPLY" : "DRY RUN"}: ${items.length} Store records.`);

  const csv = ["old_serial,new_serial,machine,item_type,ref_no,supply_rows,ledger_rows"];
  let kept = 0, renumbered = 0, unknownMachine = 0;

  for (const item of items) {
    const machine = item.machine;
    const prefix = prefixForMachine(machine);
    if (!prefix) { unknownMachine++; console.warn(`  skipped ${item.serialNumber}: unknown machine "${machine}"`); continue; }

    const current = up(item.serialNumber);
    const parsed = parseSerial(current);
    const conforming = parsed && parsed.prefix === prefix && current === item.serialNumber;

    if (conforming) {
      kept++;
      if (APPLY) {
        await reservations.updateOne(
          { _id: current },
          { $setOnInsert: { prefix: parsed.prefix, seq: parsed.seq, source: "migration", itemType: item.itemType ?? "part", createdAt: new Date() } },
          { upsert: true }
        );
      }
      continue;
    }

    if (RESERVE_ONLY) continue; // leave legacy serials exactly as they are

    // Look up how many other rows follow this serial, for the report.
    const oldNorm = current;
    const supplyFilter = { serialNumber: { $regex: new RegExp(`^\\s*${oldNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") } };
    const supplyCount = await supplies.countDocuments(supplyFilter);
    const ledgerCount = await ledger.countDocuments({ serialNumber: oldNorm });

    let newSerial = "(next " + prefix + " serial)";
    if (APPLY) {
      const [serial] = await allocateSerials(machine, 1);
      await reserveSerials([{ serial, source: "migration", itemType: item.itemType ?? "part" }]);
      await store.updateOne({ _id: item._id }, { $set: { serialNumber: serial, legacySerialNumber: item.serialNumber, itemType: item.itemType ?? "part" } });
      await supplies.updateMany(supplyFilter, { $set: { serialNumber: serial } });
      await ledger.updateMany({ serialNumber: oldNorm }, { $set: { serialNumber: serial } });
      newSerial = serial;
    }
    renumbered++;
    csv.push([item.serialNumber, newSerial, machine, item.itemType ?? "part", item.refNo ?? "", supplyCount, ledgerCount].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  }

  const file = `store-serial-migration-${APPLY ? "applied" : "dry-run"}-${new Date().toISOString().slice(0, 10)}.csv`;
  fs.writeFileSync(file, csv.join("\n") + "\n");
  console.log(`Already conforming (kept): ${kept}`);
  console.log(`${APPLY ? "Renumbered" : "Would be renumbered"}: ${renumbered}`);
  if (unknownMachine) console.log(`Skipped (machine type not recognised): ${unknownMachine}`);
  console.log(`Mapping written to ${file}`);
  if (!APPLY) console.log("Nothing was changed. Re-run with --apply after approval and a backup.");
};

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
