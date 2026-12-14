// SEED data for machine categories. The live source of truth is the
// MachineCategory collection (FSR-STO-028), loaded into utils/machineCatalog.js
// at start-up. This table is used (a) to seed an empty database and (b) as the
// fallback catalogue in unit tests, so nothing here needs a database.
//
// Names follow FSR-STO-005 ("Hitachi", "Markem-Imaje"). The spellings stored
// before this update ("HITACHI", "MARKEM IMARJE") stay valid as aliases, so no
// existing record, client machine or import file breaks. "Macsa" is the
// approved alias in FSR-STO-021.
// Prefixes: FSR-STO-038 (Macsa ID MC, BestCode BC, Sojet SJ, Savema SVM,
// Hitachi HT, EIDOS ED, Markem-Imaje MI).
export const MACHINE_REGISTRY = Object.freeze([
  { machine: "Macsa ID",     prefix: "MC",  aliases: ["Macsa"] },
  { machine: "Savema",       prefix: "SVM", aliases: [] },
  { machine: "Sojet",        prefix: "SJ",  aliases: [] },
  { machine: "BestCode",     prefix: "BC",  aliases: [] },
  { machine: "Hitachi",      prefix: "HT",  aliases: [] }, // legacy "HITACHI" matches case-insensitively
  { machine: "EIDOS",        prefix: "ED",  aliases: [] },
  { machine: "Markem-Imaje", prefix: "MI",  aliases: ["MARKEM IMARJE", "Markem Imaje"] },
]);

// Fail at start-up, not at the first save, if the table is ever edited wrongly.
{
  const prefixes = new Set();
  const names = new Set();
  for (const { machine, prefix, aliases } of MACHINE_REGISTRY) {
    if (!/^[A-Z]{2,4}$/.test(prefix)) throw new Error(`Invalid serial prefix "${prefix}" for ${machine}.`);
    if (prefixes.has(prefix)) throw new Error(`Serial prefix "${prefix}" is used by more than one machine type.`);
    prefixes.add(prefix);
    for (const n of [machine, ...aliases]) {
      const key = n.toUpperCase();
      if (names.has(key)) throw new Error(`Machine name or alias "${n}" is listed twice.`);
      names.add(key);
    }
  }
}

// Names of the seed categories (kept for callers that only need the list).
export const MACHINE_TYPES = MACHINE_REGISTRY.map((m) => m.machine);
