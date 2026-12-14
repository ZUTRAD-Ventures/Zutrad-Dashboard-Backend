// Import/template columns for FSR-STO-018. Adding a column = one row here plus a
// rule in utils/importPlan.js; templates, header matching and the preview follow.
//
// FSR-STO-018 names four template columns (Item Type, Serial, Main or Spare,
// Assigned Machine). The registration rules also need a stock code, description,
// machine type, owner and opening quantity, so those columns are included too.
export const IMPORT_COLUMNS = Object.freeze([
  { key: "itemType",        label: "Item Type",                aliases: ["type"], required: true, text: true, list: ["Part", "Consumable"], example: ["Part", "Consumable"] },
  { key: "serial",          label: "Serial",                   aliases: ["serial number", "system serial"], required: false, text: true, example: ["", "MC-0120"] },
  { key: "stockCode",       label: "Stock Code",               aliases: ["stock code"], required: true, text: true, example: ["STK-1001", "STK-1002"] },
  { key: "description",     label: "Description",              aliases: ["machine part", "part description"], required: true, text: true, example: ["Printer ribbon", "Cleaning solvent"] },
  { key: "machine",         label: "Machine Type",             aliases: ["machine", "machine category"], required: true, text: true, example: ["Macsa ID", "Macsa"] },
  { key: "partNumber",      label: "Manufacturer Part Number", aliases: ["part number", "manufacturer p/n", "mfg part number"], required: false, text: true, example: ["MFG-1001", ""] },
  { key: "classification",  label: "Main or Spare",            aliases: ["classification", "main/spare", "main spare"], required: false, text: true, list: ["Main", "Spare"], example: ["Main", ""] },
  { key: "owner",           label: "Owner",                    aliases: ["client", "client name", "owner client"], required: false, text: true, example: ["", ""] },
  { key: "quantity",        label: "Opening Quantity",         aliases: ["quantity", "qty", "opening qty"], required: true, text: false, example: [12, 5] },
  { key: "assignedMachine", label: "Assigned Machine",         aliases: ["assigned machine serial", "machine serial"], required: false, text: true, example: ["", ""] },
]);

export const headerKey = (value) => String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
