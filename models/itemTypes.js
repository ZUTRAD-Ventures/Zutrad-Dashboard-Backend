// The kinds of stock a store item / supply line can be (FSR-SUP-031, 033, 035).
// A new kind is added here (and in the frontend's supply.lines.js), not in routes.
export const ITEM_TYPES = {
  part:       { label: "Part",       hasPartNumber: true, lowStockThreshold: 2 },
  consumable: { label: "Consumable", hasPartNumber: false, lowStockThreshold: 2 },
};
export const DEFAULT_ITEM_TYPE = "part";
export const itemTypeKeys = Object.keys(ITEM_TYPES);
// Store catalog uses Part/Consumable; Supply's historical API snapshots use lower case.
// Missing old types are parts; unknown nonempty types stay invalid, never guessed.
export const itemTypeOf = (value) => value == null || value === "" ? DEFAULT_ITEM_TYPE : String(value).trim().toLowerCase();

export const lowStockThreshold = type => (ITEM_TYPES[itemTypeOf(type)]??ITEM_TYPES.part).lowStockThreshold;
