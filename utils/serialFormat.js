// Pure serial-number rules. No database and no imports, so they can be unit
// tested on their own and shared by the model, routes, import and migration.
//
// A serial is PREFIX-NNNN (FSR-STO-037): NNNN is the sequence number zero-padded
// to at least four digits; after 9999 it just grows (MC-10000). The prefix comes
// from the record's machine type (FSR-STO-038, config/machineTypes.js).
import { allPrefixes as catalogPrefixes, categoryByPrefix, resolveMachine } from "./machineCatalog.js";

export const SERIAL_PAD = 4;
// Digits beyond this could not be stored exactly as a JS number.
export const MAX_SERIAL_DIGITS = 15;

export class SerialError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SerialError";
    this.code = code;
  }
}

// Prefixes come from the live machine catalogue (config/machineTypes.js seeds it;
// MachineCategory documents replace it at start-up), so a new category needs no
// code change (FSR-STO-028, 054, 055).
export const allPrefixes = () => catalogPrefixes();
export const prefixForMachine = (machine) => resolveMachine(machine)?.prefix ?? null;
export const machineForPrefix = (prefix) => categoryByPrefix(prefix)?.name ?? null;
const isKnownPrefix = (prefix) => categoryByPrefix(prefix) !== null;
export const counterNameFor = (prefix) => `serial:${prefix}`;

export const formatSerial = (prefix, seq) => {
  if (!isKnownPrefix(prefix)) throw new SerialError("SERIAL_PREFIX_UNKNOWN", `Unknown serial prefix "${prefix}".`);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new SerialError("SERIAL_SEQUENCE_INVALID", "Serial sequence numbers start at 1.");
  return `${prefix}-${String(seq).padStart(SERIAL_PAD, "0")}`;
};

// "MC-0042" -> { prefix: "MC", seq: 42, serial: "MC-0042" }, or null when the
// text is not exactly a canonical serial. "MC-00042" (extra zero), "MC-0000",
// "mc-0042" and "MC-42" are all NOT canonical. Callers decide whether to
// upper-case first; this function never guesses.
export const parseSerial = (value) => {
  if (typeof value !== "string") return null;
  const m = /^([A-Z]{2,4})-(\d{4}|[1-9]\d{4,})$/.exec(value);
  if (!m || !isKnownPrefix(m[1]) || m[2].length > MAX_SERIAL_DIGITS) return null;
  const seq = Number(m[2]);
  return seq >= 1 ? { prefix: m[1], seq, serial: value } : null;
};

export const isCanonicalSerial = (value) => parseSerial(value) !== null;

// FSR-STO-047: an imported serial is kept only if it is canonical AND carries
// the prefix of the row's machine. Returns the serial or throws SerialError
// with a reason the importer can show next to the row.
export const checkSerialForMachine = (value, machine) => {
  const expected = prefixForMachine(machine);
  if (!expected) throw new SerialError("SERIAL_MACHINE_UNKNOWN", `"${machine}" is not a known machine type.`);
  const text = String(value ?? "").trim().toUpperCase();
  const parsed = parseSerial(text);
  if (!parsed) {
    throw new SerialError("SERIAL_FORMAT", `Serial "${String(value).trim()}" is not in the format ${expected}-NNNN (at least four digits, e.g. ${expected}-0042).`);
  }
  if (parsed.prefix !== expected) {
    throw new SerialError("SERIAL_PREFIX_MISMATCH", `Serial "${text}" has prefix ${parsed.prefix}, but ${machine} serials start with ${expected}.`);
  }
  return parsed.serial;
};

// Core allocation loop, kept free of the database so it can be tested.
//   claimBlock(n)    -> resolves to the LAST number of a block of n numbers that
//                       nobody else can receive (an atomic counter increment).
//   findTaken(list)  -> resolves to those serials of `list` already in use
//                       (imported, migrated or otherwise reserved).
// Taken numbers are skipped, so an imported MC-0120 is never issued again and
// the generated numbers stay in increasing order with no repeats.
export const MAX_ALLOCATION_ROUNDS = 50;

export const allocateSerialSequence = async ({ prefix, count, claimBlock, findTaken }) => {
  if (!Number.isInteger(count) || count < 1) throw new SerialError("SERIAL_COUNT_INVALID", "Serial count must be a positive whole number.");
  const out = [];
  for (let round = 0; out.length < count; round++) {
    if (round >= MAX_ALLOCATION_ROUNDS) throw new SerialError("SERIAL_ALLOCATION_FAILED", "Could not find free serial numbers. Please try again.");
    const need = count - out.length;
    const last = await claimBlock(need);
    const candidates = [];
    for (let seq = last - need + 1; seq <= last; seq++) candidates.push(formatSerial(prefix, seq));
    const taken = new Set(await findTaken(candidates));
    for (const c of candidates) if (!taken.has(c)) out.push(c);
  }
  return out;
};

// FSR-STO-048 / 049: an imported serial may be missing its zero padding
// ("MC-7"). That one defect is repaired and reported; anything else wrong
// (extra zeros, wrong prefix, not PREFIX-NUMBER) is refused with a reason.
// Returns { serial, padded, original } or throws SerialError.
export const normalizeImportSerial = (value, machine) => {
  const expected = prefixForMachine(machine);
  if (!expected) throw new SerialError("SERIAL_MACHINE_UNKNOWN", `"${machine}" is not a known machine type.`);
  const original = String(value ?? "").trim();
  const text = original.toUpperCase();
  const exact = parseSerial(text);
  if (exact) {
    if (exact.prefix !== expected) {
      throw new SerialError("SERIAL_PREFIX_MISMATCH", `Serial "${text}" has prefix ${exact.prefix}, but ${machine} serials start with ${expected}.`);
    }
    return { serial: exact.serial, padded: false, original };
  }
  const short = /^([A-Z]{2,4})-(\d{1,3})$/.exec(text);
  if (short && categoryByPrefix(short[1]) && Number(short[2]) >= 1) {
    if (short[1] !== expected) {
      throw new SerialError("SERIAL_PREFIX_MISMATCH", `Serial "${text}" has prefix ${short[1]}, but ${machine} serials start with ${expected}.`);
    }
    return { serial: formatSerial(short[1], Number(short[2])), padded: true, original };
  }
  throw new SerialError("SERIAL_FORMAT", `Serial "${original}" is malformed. Use ${expected}-NNNN (prefix, dash, at least four digits, e.g. ${expected}-0042).`);
};

// FSR-STO-050 / 052 / 053: pure plan for serials at import commit.
//   explicit : [{ row, serial }]   serials the file carries (already validated)
//   blanks   : [{ row, prefix }]   rows that need a serial, in FILE order
//   counters : { PREFIX: currentSeq }
// Per prefix the sequence is first RAISED to the highest explicit serial in the
// batch, then ONE contiguous block is reserved for the blank rows in file order.
// Returns { raiseTo, blocks, assigned } where raiseTo[prefix] is the value the
// counter must be at least, blocks[prefix] = { start, count }, assigned = Map(row -> serial).
export const planImportSerials = ({ explicit = [], blanks = [], counters = {} }) => {
  const raiseTo = {};
  const blocks = {};
  const assigned = new Map();
  const highest = {};
  for (const { serial } of explicit) {
    const p = parseSerial(serial);
    if (!p) throw new SerialError("SERIAL_FORMAT", `"${serial}" is not a valid serial.`);
    highest[p.prefix] = Math.max(highest[p.prefix] ?? 0, p.seq);
  }
  const prefixes = new Set([...Object.keys(highest), ...blanks.map((b) => b.prefix)]);
  for (const prefix of prefixes) {
    const base = Math.max(counters[prefix] ?? 0, highest[prefix] ?? 0);
    raiseTo[prefix] = base;
    const mine = blanks.filter((b) => b.prefix === prefix);
    if (mine.length) {
      blocks[prefix] = { start: base + 1, count: mine.length };
      mine.forEach((b, i) => assigned.set(b.row, formatSerial(prefix, base + 1 + i)));
      raiseTo[prefix] = base + mine.length;
    }
  }
  return { raiseTo, blocks, assigned };
};

// Highest sequence number found among serials of one prefix (0 when none).
export const highestSeqForPrefix = (serials, prefix) =>
  serials.reduce((max, s) => { const p = parseSerial(s); return p && p.prefix === prefix ? Math.max(max, p.seq) : max; }, 0);
