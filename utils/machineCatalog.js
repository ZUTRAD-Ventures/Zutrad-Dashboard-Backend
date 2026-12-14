// In-memory machine catalogue: the ONE place that turns a typed machine name,
// an alias or a stored id into a category (FSR-STO-021, 028).
//
//   - No database import: models and pure helpers can depend on it.
//   - Seeded from config/machineTypes.js, so unit tests need no database.
//   - services/machineCategories.js replaces the contents from MongoDB at
//     start-up and after every change (loadCatalog).
//
// A category is { id, name, prefix, aliases: [string], isActive }. Names and
// aliases resolve case-insensitively (Unicode NFKC, whitespace collapsed).
import { MACHINE_REGISTRY } from "../config/machineTypes.js";

export const catalogKey = (value) =>
  String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toUpperCase();

// Live list of ACTIVE category names. The array object never changes identity
// (it is mutated in place) so `import { MACHINE_TYPES }` stays current.
export const MACHINE_TYPES = [];

let entries = [];
let byKey = new Map();
let byId = new Map();
let byPrefix = new Map();
let version = 0;

export const loadCatalog = (list) => {
  entries = list.map((e) => ({
    id: String(e.id),
    name: e.name,
    prefix: e.prefix,
    aliases: [...(e.aliases ?? [])],
    isActive: e.isActive !== false,
  }));
  byKey = new Map();
  byId = new Map();
  byPrefix = new Map();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    byPrefix.set(entry.prefix, entry);
    for (const label of [entry.name, ...entry.aliases]) {
      const key = catalogKey(label);
      // The first category to claim a label keeps it; services reject clashes on write.
      if (key && !byKey.has(key)) byKey.set(key, entry);
    }
  }
  MACHINE_TYPES.splice(0, MACHINE_TYPES.length, ...entries.filter((e) => e.isActive).map((e) => e.name));
  version += 1;
  return entries;
};

export const seedCatalog = () =>
  loadCatalog(MACHINE_REGISTRY.map((m) => ({ id: `seed:${m.prefix}`, name: m.machine, prefix: m.prefix, aliases: m.aliases, isActive: true })));

seedCatalog();

export const catalogVersion = () => version;
export const allCategories = () => entries.map((e) => ({ ...e, aliases: [...e.aliases] }));
export const activeCategories = () => allCategories().filter((e) => e.isActive);

// Any category (active or not) by name / alias / id.
export const resolveMachine = (input) => {
  if (input && typeof input === "object") input = input.id ?? input.name ?? input.machine;
  const text = String(input ?? "");
  return byId.get(text) ?? byKey.get(catalogKey(text)) ?? null;
};
// Only a category that may receive NEW records.
export const resolveActiveMachine = (input) => {
  const entry = resolveMachine(input);
  return entry?.isActive ? entry : null;
};
export const categoryByPrefix = (prefix) => byPrefix.get(prefix) ?? null;
export const allPrefixes = () => entries.map((e) => e.prefix);

// "macsa" / "MACSA ID" -> "Macsa ID" (current name). Unknown text is returned unchanged.
export const canonicalMachine = (value) => {
  if (typeof value !== "string") return value;
  return resolveMachine(value)?.name ?? value;
};
export const isActiveMachineName = (value) => Boolean(resolveActiveMachine(value));
