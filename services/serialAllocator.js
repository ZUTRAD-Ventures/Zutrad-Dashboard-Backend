// THE serial allocator (NFSR-STO-009).
//
// This is the ONLY module that reads or writes the serial sequence counters
// (`Counter` documents named "serial:<PREFIX>") and the permanent
// `SerialReservation` rows. Creation (services/itemCreation.js), import commit,
// correction, migration (services/migration.js), machine-category management and
// the legacy scripts all go through the functions below. tests/nfsr-sto-serial.test.js
// contains a static guard that fails if any other file starts touching them.
//
// Rules this module enforces:
//   * NFSR-STO-007  The sequence is incremented with the SAME MongoDB session as the
//                   record insert, so a rollback undoes both. A call without a
//                   session is refused (SERIAL_TRANSACTION_REQUIRED) unless the
//                   caller says `allowStandalone: true` (scripts / tests only).
//   * NFSR-STO-008  Uniqueness is backed by unique indexes (SerialReservation._id,
//                   SerialReservation(prefix, seq), StoreItem.serialNumber); this
//                   module additionally skips numbers that are already taken.
//   * NFSR-STO-010  The prefix of a machine comes from the live catalogue
//                   (MachineCategory master data -> utils/machineCatalog.js), never
//                   from a table in this file.
//
// The pure format / numbering rules stay in utils/serialFormat.js (no database).
import Counter from "../models/Counter.js";
import SerialReservation from "../models/SerialReservation.js";
import StoreItem from "../models/StoreItem.js";
import {
  SerialError, allPrefixes, allocateSerialSequence, counterNameFor, formatSerial, parseSerial, prefixForMachine,
} from "../utils/serialFormat.js";

export { SerialError };

const COUNTER_NAME = /^serial:/;
const prefixOrThrow = (machine) => {
  const prefix = prefixForMachine(machine);
  if (!prefix) throw new SerialError("SERIAL_MACHINE_UNKNOWN", `"${machine}" is not a known machine type.`);
  return prefix;
};
// Same shape as services/storeCore.js fail(): the route layer turns `status` into the HTTP status.
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const sess = (session) => (session ? { session } : {});

// NFSR-STO-007: sequence writes must join the record's transaction.
const requireSession = (session, allowStandalone, what) => {
  if (!session && !allowStandalone) {
    throw new SerialError("SERIAL_TRANSACTION_REQUIRED", `${what} must run inside the same database transaction as the record insert.`);
  }
};

// ── reads ───────────────────────────────────────────────────────────────────
// Which of these serials are already in use? Looks at the permanent reservations
// AND at live Store records, so a legacy record that was never reserved
// (before the migration is run) is still protected.
export const takenAmong = async (serials, { session } = {}) => {
  if (!serials.length) return [];
  const reserved = await SerialReservation.find({ _id: { $in: serials } }).select("_id").session(session ?? null).lean();
  const live = await StoreItem.find({ serialNumber: { $in: serials } }).select("serialNumber").session(session ?? null).lean();
  return [...reserved.map((r) => r._id), ...live.map((l) => l.serialNumber)];
};

export const isReserved = async (serial, { session } = {}) =>
  Boolean(await SerialReservation.findById(serial).select("_id").session(session ?? null).lean());

// True when any serial of this prefix was ever reserved (the prefix can then never change, FSR-STO-056).
export const prefixHasReservations = async (prefix) => Boolean(await SerialReservation.exists({ prefix }));

// { MC: 42, ... } current value of every serial counter.
export const readCounters = async ({ session } = {}) =>
  Object.fromEntries((await Counter.find({ _id: COUNTER_NAME }).session(session ?? null).lean()).map((c) => [c._id.slice(7), c.seq]));

// Every permanent reservation as { _id, prefix, seq } (used by migration planning).
export const readReservations = async ({ session } = {}) =>
  SerialReservation.find({}).select("_id prefix seq").session(session ?? null).lean();

// NFSR-STO-008: key for utils/atomic.js runAtomic({ lockKey }): saves that draw from the same
// serial counter queue up in this process instead of colliding. null when the machine is unknown.
export const serialLockKey = (machine) => { const prefix = prefixForMachine(machine); return prefix ? counterNameFor(prefix) : null; };

// ── issuing ─────────────────────────────────────────────────────────────────
// FSR-STO-039/040: next `count` serials for a machine type. The counter is one
// document per prefix, bumped with an atomic $inc inside the caller's transaction,
// so two simultaneous saves always receive different numbers and a rolled-back save
// gives its numbers back. Parts and consumables share the counter.
export const allocateSerials = async (machine, count = 1, { session, allowStandalone = false } = {}) => {
  requireSession(session, allowStandalone, "Serial allocation");
  const prefix = prefixOrThrow(machine);
  return allocateSerialSequence({
    prefix,
    count,
    claimBlock: async (n) => {
      const doc = await Counter.findOneAndUpdate(
        { _id: counterNameFor(prefix) },
        { $inc: { seq: n } },
        { new: true, upsert: true, ...sess(session) }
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

// Idempotent variant for migration: reserves only the serials that are not yet
// reserved and returns how many rows were added (0 on a repeat run = no write).
export const reserveMissing = async (entries, { session } = {}) => {
  if (!entries.length) return 0;
  const have = new Set((await SerialReservation.find({ _id: { $in: entries.map((e) => e.serial) } }).select("_id").session(session ?? null).lean()).map((r) => r._id));
  const missing = entries.filter((e) => !have.has(e.serial));
  await reserveSerials(missing, { session });
  return missing.length;
};

// FSR-STO-050/052: raise a counter to at least `atLeast` (never lowers it). Used by
// import (explicit serials in the file) and by migration seeding. Returns true only
// when the counter really changed, so callers can tell a repeat run changed nothing.
export const raiseSequence = async (prefix, atLeast, { session, allowStandalone = false } = {}) => {
  requireSession(session, allowStandalone, "Raising a serial sequence");
  if (!Number.isSafeInteger(atLeast) || atLeast < 0) throw new SerialError("SERIAL_SEQUENCE_INVALID", "Sequence must be a non-negative whole number.");
  const res = await Counter.updateOne({ _id: counterNameFor(prefix) }, { $max: { seq: atLeast } }, { upsert: true, ...sess(session) });
  return (res.modifiedCount ?? 0) > 0 || (res.upsertedCount ?? 0) > 0;
};

// FSR-STO-053: ONE contiguous block of `count` free serials for a prefix. A taken
// number inside the block means it is not clean, so another block is claimed.
export const claimBlock = async (prefix, count, { session, allowStandalone = false, attempts = 5 } = {}) => {
  requireSession(session, allowStandalone, "Claiming a serial block");
  const name = counterNameFor(prefix);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const doc = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: count } }, { upsert: true, new: true, ...sess(session) });
    const candidates = Array.from({ length: count }, (_, i) => formatSerial(prefix, doc.seq - count + 1 + i));
    if (!(await takenAmong(candidates, { session })).length) return candidates;
  }
  throw httpError(409, "Could not reserve a contiguous block of serials. Please try again.", "SERIAL_BLOCK_FAILED");
};

// FSR-STO-041: the serial the next save for this machine would receive. Read
// only: nothing is reserved, so it is "expected", not guaranteed.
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

// ── counters as master-data follow-ups (NFSR-STO-010) ───────────────────────
// A category created in master data gets its counter (at 0) with no code change.
export const ensureCounter = (prefix, { session } = {}) =>
  Counter.updateOne({ _id: counterNameFor(prefix) }, { $setOnInsert: { seq: 0 } }, { upsert: true, ...sess(session) });

// Called once at start-up for every prefix in the live catalogue, so the first two
// simultaneous saves for a prefix never race to create the counter document.
export const ensureSerialCounters = () => Promise.all(allPrefixes().map((prefix) => ensureCounter(prefix)));

// Drops a counter that never issued anything (prefix change while unused, FSR-STO-056).
export const releaseUnusedCounter = (prefix) => Counter.deleteOne({ _id: counterNameFor(prefix), seq: 0 });
