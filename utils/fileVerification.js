// Content verification for report attachments (FSR-REP-003).
//
// The browser-supplied MIME type and the file extension are never trusted on
// their own: the real type is detected from the file's bytes and must agree
// with the extension. Allowed formats: PDF, PNG, JPEG, DOCX, XLSX.
import fs from "fs/promises";
import path from "path";

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;   // 100 MB each
export const MAX_TOTAL_BYTES = 250 * 1024 * 1024;  // 250 MB per report

const TYPES = {
  pdf:  { mime: "application/pdf", canonicalExt: ".pdf" },
  png:  { mime: "image/png", canonicalExt: ".png" },
  jpeg: { mime: "image/jpeg", canonicalExt: ".jpg" },
  docx: { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", canonicalExt: ".docx" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", canonicalExt: ".xlsx" },
};

const EXTENSION_TO_TYPE = {
  ".pdf": "pdf",
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".docx": "docx",
  ".xlsx": "xlsx",
};

export const ALLOWED_EXTENSIONS = Object.keys(EXTENSION_TO_TYPE);
export const ALLOWED_FORMATS_TEXT = "PDF, PNG, JPEG, DOCX or XLSX";

export const typeForExtension = (originalName) =>
  EXTENSION_TO_TYPE[path.extname(String(originalName ?? "")).toLowerCase()] ?? null;

// Reads the ZIP central directory (no decompression) and returns entry names,
// or null if the file is not a readable, non-zip64 ZIP.
const readZipEntryNames = async (handle, size) => {
  const tailLen = Math.min(size, 65557);
  const tail = Buffer.alloc(tailLen);
  await handle.read(tail, 0, tailLen, size - tailLen);

  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return null;

  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) return null;   // zip64: not an Office file we expect
  if (cdSize > 8 * 1024 * 1024 || cdOffset + cdSize > size) return null;

  const cd = Buffer.alloc(cdSize);
  await handle.read(cd, 0, cdSize, cdOffset);

  const names = [];
  let pos = 0;
  while (pos + 46 <= cdSize && cd.readUInt32LE(pos) === 0x02014b50) {
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    if (pos + 46 + nameLen > cdSize) return null;
    names.push(cd.toString("utf8", pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
};

// Returns { ok: true, type, mime, ext } or { ok: false, reason }.
export const verifyFileContent = async (filePath, originalName) => {
  const claimed = typeForExtension(originalName);
  if (!claimed) {
    return { ok: false, reason: `"${originalName}" is not an allowed format. Allowed: ${ALLOWED_FORMATS_TEXT}.` };
  }

  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const { size } = await handle.stat();
    if (size === 0) return { ok: false, reason: `"${originalName}" is empty.` };

    const head = Buffer.alloc(Math.min(size, 1024));
    await handle.read(head, 0, head.length, 0);

    let detected = null;
    if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) detected = "png";
    else if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) detected = "jpeg";
    else if (head.includes(Buffer.from("%PDF-"))) detected = "pdf";
    else if (head.readUInt32LE(0) === 0x04034b50) {
      const names = await readZipEntryNames(handle, size);
      if (names && names.includes("[Content_Types].xml")) {
        if (names.some((n) => /(^|\/)vbaProject\.bin$/i.test(n))) {
          return { ok: false, reason: `"${originalName}" contains macros, which are not allowed.` };
        }
        if (names.includes("word/document.xml")) detected = "docx";
        else if (names.includes("xl/workbook.xml")) detected = "xlsx";
      }
    }

    if (!detected) {
      return { ok: false, reason: `"${originalName}" is not a valid ${ALLOWED_FORMATS_TEXT} file.` };
    }
    if (detected !== claimed) {
      return { ok: false, reason: `"${originalName}" content does not match its file extension.` };
    }
    return { ok: true, type: detected, mime: TYPES[detected].mime, ext: TYPES[detected].canonicalExt };
  } catch {
    return { ok: false, reason: `"${originalName}" could not be read.` };
  } finally {
    await handle?.close().catch(() => {});
  }
};
