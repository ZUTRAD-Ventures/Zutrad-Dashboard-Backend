// CSV writer for the report export (FSR-REP-011), RFC 4180 style: CRLF row
// breaks, cells containing a comma, quote or line break are quoted, and quotes
// are doubled.
//
// Cells that start with = + - @ (or a tab / carriage return) would be run as a
// formula by Excel and similar tools, so they get a leading apostrophe. Plain
// numbers such as -5 are left alone; text like "007" is untouched, so leading
// zeros survive.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

export const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (FORMULA_START.test(text) && !PLAIN_NUMBER.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const toCsv = (header, rows) =>
  [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
