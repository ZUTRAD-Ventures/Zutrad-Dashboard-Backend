// /store/import/* : template, preview, confirm, cancel, report (FSR-STO-018..022).
// Every route needs the explicit import capability (FSR-STO-020): no permission,
// no preview and no commit.
import express from "express";
import multer from "multer";
import { verifyToken } from "../middleware/auth.js";
import { requireCapability } from "../middleware/storeAuth.js";
import { IMPORT_LIMITS } from "../config/storePolicy.js";
import { buildTemplate, cancelImport, confirmImport, errorsCsv, getBatch, previewImport, reportView } from "../services/importService.js";
import { hasCapability } from "../config/storePolicy.js";

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_LIMITS.maxBytes, files: 1 } });
const gate = [verifyToken, requireCapability("import", "You need the Store import permission to import stock.")];
const send = (res, err) => res.status(err.status || 500).json({ message: err.message, ...(typeof err.code === "string" ? { code: err.code } : {}), ...(err.missingColumns ? { missingColumns: err.missingColumns } : {}) });

router.get("/template", ...gate, (req, res) => {
  const format = req.query.format === "xlsx" ? "xlsx" : "csv";
  const t = buildTemplate(format);
  res.setHeader("Content-Type", t.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${t.filename}"`);
  res.send(t.buffer);
});

router.post("/preview", ...gate, (req, res) => {
  upload.single("file")(req, res, async (uploadErr) => {
    if (uploadErr) return res.status(uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message: uploadErr.code === "LIMIT_FILE_SIZE" ? `The file is larger than ${IMPORT_LIMITS.maxBytes / 1024 / 1024} MB.` : uploadErr.message, code: uploadErr.code === "LIMIT_FILE_SIZE" ? "FILE_TOO_LARGE" : "UPLOAD_FAILED" });
    try {
      const defaultMachine = typeof req.body?.defaultMachine === "string" ? req.body.defaultMachine : typeof req.query.defaultMachine === "string" ? req.query.defaultMachine : "";
      res.status(201).json(await previewImport({ file: req.file, defaultMachine, userId: req.userId }));
    } catch (err) { send(res, err); }
  });
});

router.post("/:id/confirm", ...gate, async (req, res) => {
  try {
    const { batch } = await confirmImport({ batchId: req.params.id, userId: req.userId, rowNumbers: req.body?.rowNumbers, acknowledged: req.body?.acknowledgeRegistrationOnly });
    res.json(reportView(batch));
  } catch (err) { send(res, err); }
});

router.post("/:id/cancel", ...gate, async (req, res) => {
  try { res.json(reportView(await cancelImport({ batchId: req.params.id, userId: req.userId }))); }
  catch (err) { send(res, err); }
});

router.get("/:id", ...gate, async (req, res) => {
  try { res.json({ ...reportView(await getBatch({ batchId: req.params.id, userId: req.userId, isReviewer: req.userRole === "superadmin" })) }); }
  catch (err) { send(res, err); }
});

router.get("/:id/errors.csv", ...gate, async (req, res) => {
  try {
    const batch = await getBatch({ batchId: req.params.id, userId: req.userId, isReviewer: req.userRole === "superadmin" });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="import-errors-${batch._id}.csv"`);
    res.send("\ufeff" + errorsCsv(batch));
  } catch (err) { send(res, err); }
});

export default router;
