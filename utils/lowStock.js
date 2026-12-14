// Low-stock rules without a database (FSR-STO-015, 016, 072, 073).
import { DEFAULT_SETTINGS } from "../config/storePolicy.js";

// "At or below": zero stock and exact equality are both low.
export const isLowStock = (quantity, threshold) => Number(quantity) <= Number(threshold);

export const thresholdFor = (itemType, settings = {}) =>
  itemType === "Consumable"
    ? (settings.consumableLowStockThreshold ?? DEFAULT_SETTINGS.consumableLowStockThreshold)
    : (settings.partLowStockThreshold ?? DEFAULT_SETTINGS.partLowStockThreshold);

// wasFlagged -> nowLow: "enter" fires the alert, "recover" re-arms it, "none" does nothing.
export const lowStockTransition = (wasFlagged, nowLow) =>
  !wasFlagged && nowLow ? "enter" : wasFlagged && !nowLow ? "recover" : "none";

// The flag shown in the list, with the text and icon hint the UI needs (WCAG 1.4.1).
export const lowStockView = (quantity, itemType, settings) => {
  const threshold = thresholdFor(itemType, settings);
  const low = isLowStock(quantity, threshold);
  return { low, threshold, label: low ? (Number(quantity) === 0 ? "Out of stock" : "Low stock") : "", icon: low ? "warning" : "" };
};
