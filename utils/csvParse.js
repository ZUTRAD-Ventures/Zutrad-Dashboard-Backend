// RFC 4180 CSV reader for imports (FSR-STO-018). Handles a UTF-8 BOM, quoted
// cells with commas / quotes / line breaks, and CR, LF or CRLF row ends. It
// returns every cell as text so identifiers keep their leading zeros (FSR-STO-021).
export class CsvError extends Error {}

export const parseCsv = (input) => {
  let text = Buffer.isBuffer(input) ? input.toString("utf8") : String(input ?? "");
  if (text.includes("\u0000")) throw new CsvError("The file contains binary data and is not a CSV text file.");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  const endCell = () => { row.push(cell); cell = ""; };
  const endRow = () => { endCell(); rows.push(row); row = []; };
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      cell += c; i += 1; continue;
    }
    if (c === '"' && cell === "") { quoted = true; i += 1; continue; }
    if (c === ",") { endCell(); i += 1; continue; }
    if (c === "\r") { endRow(); i += text[i + 1] === "\n" ? 2 : 1; continue; }
    if (c === "\n") { endRow(); i += 1; continue; }
    cell += c; i += 1;
  }
  if (quoted) throw new CsvError("A quoted cell is not closed. Check the file for a stray quote.");
  if (cell !== "" || row.length) endRow();
  return rows;
};
