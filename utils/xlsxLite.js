// Minimal, dependency-light XLSX reader/writer for Store imports and templates
// (FSR-STO-018). Only what an import needs: the FIRST worksheet as a grid of
// text cells, and a one-sheet workbook with text-formatted identifier columns
// (so Excel keeps leading zeros, FSR-STO-021) and drop-down lists.
//
// Safety (ASVS V5): the archive is inspected before anything is inflated; the
// number of entries and the total uncompressed size are capped, which stops a
// zip bomb. Only XML parts we read are inflated. Nothing is evaluated.
import { strFromU8, unzipSync, zipSync, strToU8 } from "fflate";
import { IMPORT_LIMITS } from "../config/storePolicy.js";

export class XlsxError extends Error {}

const MAX_ENTRIES = 200;
const unescapeXml = (s) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e) => {
    if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">";
    if (e === "quot") return '"'; if (e === "apos") return "'";
    const code = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
  });
const escapeXml = (s) => String(s ?? "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));

const colIndex = (ref) => {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};
const colName = (i) => { let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

const textOf = (xml) => {
  // <t> pieces inside <si> / <is>, ignoring phonetic runs (<rPh>).
  const clean = xml.replace(/<rPh[\s\S]*?<\/rPh>/g, "");
  let out = "";
  for (const m of clean.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += unescapeXml(m[1]);
  return out;
};

export const readXlsx = (buffer) => {
  let entries;
  let total = 0;
  let count = 0;
  const wanted = (name) => name === "xl/workbook.xml" || name === "xl/_rels/workbook.xml.rels" || name === "xl/sharedStrings.xml" || /^xl\/worksheets\/[^/]+\.xml$/.test(name);
  try {
    entries = unzipSync(new Uint8Array(buffer), {
      filter: (f) => {
        count += 1;
        total += f.originalSize;
        if (count > MAX_ENTRIES) throw new XlsxError("The workbook has too many parts.");
        if (total > IMPORT_LIMITS.maxUncompressedBytes) throw new XlsxError("The workbook expands to an unreasonable size and was refused.");
        return wanted(f.name);
      },
    });
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    throw new XlsxError("The file is not a readable XLSX workbook.");
  }
  const get = (name) => (entries[name] ? strFromU8(entries[name]) : null);
  if (!get("xl/workbook.xml")) throw new XlsxError("The file is not an Excel workbook (no workbook part found).");

  // First sheet in workbook order -> its part name via the relationships file.
  let sheetPath = null;
  const firstSheet = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(get("xl/workbook.xml"));
  const rels = get("xl/_rels/workbook.xml.rels");
  if (firstSheet && rels) {
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = /\bId="([^"]+)"/.exec(m[0])?.[1];
      const target = /\bTarget="([^"]+)"/.exec(m[0])?.[1];
      if (id === firstSheet[1] && target) { sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`; break; }
    }
  }
  if (!sheetPath || !entries[sheetPath]) sheetPath = Object.keys(entries).filter((n) => /^xl\/worksheets\//.test(n)).sort()[0];
  const sheet = sheetPath ? get(sheetPath) : null;
  if (!sheet) throw new XlsxError("The workbook has no worksheet.");

  const shared = [];
  const sst = get("xl/sharedStrings.xml");
  if (sst) for (const m of sst.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]));

  const rows = [];
  for (const rm of sheet.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowNo = Number(/\br="(\d+)"/.exec(rm[1])?.[1] ?? rows.length + 1);
    const cells = [];
    for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "n";
      const body = cm[2] ?? "";
      let value = "";
      if (type === "inlineStr") value = textOf(body);
      else {
        const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
        if (v !== undefined) {
          if (type === "s") value = shared[Number(v)] ?? "";
          else if (type === "b") value = v === "1" ? "TRUE" : "FALSE";
          else value = unescapeXml(v);
        }
      }
      cells[ref ? colIndex(ref) : cells.length] = value;
    }
    while (rows.length < rowNo - 1) rows.push([]);
    rows[rowNo - 1] = Array.from(cells, (c) => c ?? "");
  }
  return rows;
};

// columns: [{ label, text, list?, width? }]  examples: array of row arrays.
export const writeXlsx = ({ sheetName = "Import", columns, examples = [] }) => {
  const rowsXml = [];
  const cell = (r, c, value, style) => {
    const ref = `${colName(c)}${r}`;
    if (typeof value === "number") return `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
    if (value === "" || value === undefined || value === null) return `<c r="${ref}" s="${style}"/>`;
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
  };
  rowsXml.push(`<row r="1">${columns.map((col, c) => cell(1, c, col.label, 2)).join("")}</row>`);
  examples.forEach((ex, i) => {
    rowsXml.push(`<row r="${i + 2}">${columns.map((col, c) => cell(i + 2, c, ex[c], col.text ? 1 : 0)).join("")}</row>`);
  });
  const lists = columns.map((col, c) => (col.list ? `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${colName(c)}2:${colName(c)}501"><formula1>"${escapeXml(col.list.join(","))}"</formula1></dataValidation>` : "")).filter(Boolean);
  const cols = columns.map((col, c) => `<col min="${c + 1}" max="${c + 1}" width="${col.width ?? 22}" customWidth="1"/>`).join("");
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${rowsXml.join("")}</sheetData>${lists.length ? `<dataValidations count="${lists.length}">${lists.join("")}</dataValidations>` : ""}</worksheet>`;
  // Style 1 = text format ("@") so identifiers such as 0042 are never turned into numbers; style 2 = bold header.
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs></styleSheet>`;
  const files = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(sheet),
    "xl/styles.xml": strToU8(styles),
  };
  return Buffer.from(zipSync(files));
};
