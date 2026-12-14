// Database side of serial numbers (FSR-STO-037 ... 047). The format rules live
// in serialFormat.js; machine prefixes live in config/machineTypes.js.
//
// All functions take an optional MongoDB `session` so they can join the same
// transaction as the Store record being saved (see utils/atomic.js runAtomic).
import Counter from "../models/Counter.js";
import SerialReservation from "../models/SerialReservation.js";
import StoreItem from "../models/StoreItem.js";
import {
  SerialError, allPrefixes, allocateSerialSequence, counterNameFor, formatSerial, parseSerial, prefixForMachine,
} from "./serialFormat.js";

export { SerialError };

const prefixOrThrow = (machine) => {
  const prefix = prefixForMachine(machine);
  if (!prefix) throw new SerialError("SERIAL_MACHINE_UNKNOWN", `"${machine}" is not a known machine type.`);
  return prefix;
};

// Which of these serials are already in use? Looks at the permanent reservations
// AND at live Store records, so a legacy record that was never reserved
// (before the migration is run) is still protected.
export const takenAmong = async (serials, { session } = {}) => {
  if (!serials.length) return [];
  const [reserved, live] = await Promise.all([
    SerialReservation.find({ _id: { $in: serials } }).select("_id").session(session ?? null).lean(),
    StoreItem.find({ serialNumber: { $in: serials } }).select("serialNumber").session(session ?? null).lean(),
  ]);
  return [...reserved.map((r) => r._id), ...live.map((l) => l.serialNumber)];
};

// FSR-STO-039/040: next `count` serials for a machine type. The counter is one
// document per prefix, bumped with an atomic $inc, so two simultaneous saves
// always receive different numbers. The sequence is shared by parts and
// consumables because both draw from the same counter.
export const allocateSerials = async (machine, count = 1, { session } = {}) => {
  const prefix = prefixOrThrow(machine);
  return allocateSerialSequence({
    prefix,
    count,
    claimBlock: async (n) => {
      const doc = await Counter.findOneAndUpdate(
        { _id: counterNameFor(prefix) },
        { $inc: { seq: n } },
        { new: true, upsert: true, session: session ?? undefined }
      );
      return doc.seq;
    },
    findTaken: (list) => takenAmong(list, { session }),
  });
};

// Writes the permanent reservation rows for serials about to be saved.
// `entries`: [{ serial, source, itemType }]. When there is no transaction
// (standalone MongoDB) `undo` is given and receives a step that releases the
// reservations again if a later step fails. The step uses the raw collection
// on purpose: reservation rows are append-only for every other code path.
export const reserveSerials = async (entries, { session, undo } = {}) => {
  if (!entries.length) return;
  const docs = entries.map(({ serial, source, itemType = "part" }) => {
    const parsed = parseSerial(serial);
    if (!parsed) throw new SerialError("SERIAL_FORMAT", `"${serial}" is not a valid serial.`);
    return { _id: serial, prefix: parsed.prefix, seq: parsed.seq, source, itemType };
  });
  await SerialReservation.insertMany(docs, { session: session ?? undefined, ordered: true });
  if (undo) undo.push(() => SerialReservation.collection.deleteMany({ _id: { $in: docs.map((d) => d._id) } }));
};

// FSR-STO-041: the serial the next save for this machine would receive. Read
// only: nothing is reserved, so it is "expected", not guaranteed (another user
// may save first). The real serial is always decided by the server on save.
export const peekNextSerial = async (machine) => {
  const prefix = prefixOrThrow(machine);
  const counter = await Counter.findById(counterNameFor(prefix)).lean();
  let seq = (counter?.seq ?? 0) + 1;
  for (let round = 0; round < 50; round++) {
    const batch = Array.from({ length: 20 }, (_, i) => formatSerial(prefix, seq + i));
    const taken = new Set(await takenAmong(batch));
    const free = batch.find((s) => !taken.has(s));
    if (free) return free;
    seq += batch.length;
  }
  throw new SerialError("SERIAL_ALLOCATION_FAILED", "Could not work out the next serial.");
};

// Creates each prefix's counter (at 0) if it does not exist yet. Called once at
// start-up so the first two simultaneous saves for a prefix never race to create
// the counter document inside their transactions.
export const ensureSerialCounters = () =>
  Promise.all(allPrefixes().map((prefix) =>
    Counter.updateOne({ _id: counterNameFor(prefix) }, { $setOnInsert: { seq: 0 } }, { upsert: true })
  ));
