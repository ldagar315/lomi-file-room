import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import express, { Request, Response, NextFunction } from "express";
import multer from "multer";
import { apiPort, expectedFields, uploadDir } from "./config";
import { pool, inTransaction } from "./db";
import { migrate } from "./migrate";
import { seedFixtures } from "./seed";
import { enqueueExtraction, extractionQueue, redisConnection } from "./queue";
import { createExtractionJob } from "./extraction";
import { valueForDisplay } from "./core";

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
app.use(express.json({ limit: "1mb" }));
app.use((req, _res, next) => {
  if (req.path.startsWith("/documents") || req.path.startsWith("/values")) {
    req.url = "/api" + req.url;
  }
  next();
});

function progressQuery(versionId: string): Promise<{ rows: Array<Record<string, string | number>> }> {
  return pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE review_status = 'pending')::int AS pending,
       COUNT(*) FILTER (WHERE review_status = 'approved')::int AS approved,
       COUNT(*) FILTER (WHERE review_status = 'corrected')::int AS corrected,
       COUNT(*) FILTER (WHERE carried_over = TRUE)::int AS carried_over,
       COUNT(*)::int AS total
     FROM extracted_values WHERE version_id = $1`,
    [versionId]
  );
}

async function currentVersion(documentId: string): Promise<{ id: string; version_number: number; status: string } | undefined> {
  const result = await pool.query(
    `SELECT id, version_number, status FROM document_versions
     WHERE document_id = $1 ORDER BY version_number DESC LIMIT 1`,
    [documentId]
  );
  return result.rows[0];
}

function safeFilename(filename: string): string {
  return path.basename(filename).replace(/[^\w.() -]/g, "_").slice(0, 120) || "document.pdf";
}

function validatePdf(file: Express.Multer.File): void {
  const header = file.buffer.subarray(0, 5).toString("ascii");
  if (header !== "%PDF-") throw Object.assign(new Error("Upload must be a PDF file."), { status: 400 });
}

async function persistUpload(file: Express.Multer.File, documentId: string, version: number): Promise<{ filepath: string; filename: string }> {
  await fs.mkdir(uploadDir, { recursive: true });
  const filename = safeFilename(file.originalname);
  const filepath = path.join(uploadDir, documentId + "-v" + version + "-" + randomUUID() + ".pdf");
  await fs.writeFile(filepath, file.buffer);
  return { filepath, filename };
}

function enqueueInBackground(versionId: string, context: string): void {
  void enqueueExtraction(versionId).catch((error) => {
    console.error(context + ": durable job will be picked up by worker recovery", error);
  });
}

app.get("/health", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ status: "ok" });
});

app.get("/api/documents", async (_req, res) => {
  const result = await pool.query(
    `SELECT d.id, d.doc_type AS type, d.title, d.created_at,
       v.id AS version_id, v.version_number, v.status,
       COALESCE(p.pending, 0)::int AS pending,
       COALESCE(p.approved, 0)::int AS approved,
       COALESCE(p.corrected, 0)::int AS corrected,
       COALESCE(p.carried_over, 0)::int AS carried_over,
       COALESCE(p.total, 0)::int AS total,
       j.last_error
     FROM documents d
     LEFT JOIN LATERAL (
       SELECT id, version_number, status FROM document_versions
       WHERE document_id = d.id ORDER BY version_number DESC LIMIT 1
     ) v ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         COUNT(*) FILTER (WHERE review_status = 'pending') AS pending,
         COUNT(*) FILTER (WHERE review_status = 'approved') AS approved,
         COUNT(*) FILTER (WHERE review_status = 'corrected') AS corrected,
         COUNT(*) FILTER (WHERE carried_over = TRUE) AS carried_over,
         COUNT(*) AS total
       FROM extracted_values WHERE version_id = v.id
     ) p ON TRUE
     LEFT JOIN extraction_jobs j ON j.version_id = v.id
     ORDER BY d.created_at DESC`
  );
  res.json({ documents: result.rows });
});

app.post("/api/documents", upload.single("file"), async (req: Request, res: Response) => {
  if (!req.file) return res.status(400).json({ error: "Choose a PDF file to upload." });
  validatePdf(req.file);
  const type = String(req.body.type || "");
  if (!expectedFields[type]) return res.status(400).json({ error: "Choose a supported document type." });
  const id = randomUUID();
  const title = String(req.body.title || path.parse(req.file.originalname).name).trim().slice(0, 180) || "Untitled document";
  const stored = await persistUpload(req.file, id, 1);
  const versionId = randomUUID();
  await inTransaction(async (client) => {
    await client.query("INSERT INTO documents (id, doc_type, title) VALUES ($1, $2, $3)", [id, type, title]);
    await client.query(
      `INSERT INTO document_versions (id, document_id, version_number, original_filename, file_path, status)
       VALUES ($1, $2, 1, $3, $4, 'queued')`,
      [versionId, id, stored.filename, stored.filepath]
    );
    await client.query("INSERT INTO extraction_jobs (id, version_id, status) VALUES ($1, $2, 'queued')", [randomUUID(), versionId]);
  });
  enqueueInBackground(versionId, "Queue enqueue failed");
  res.status(202).json({ id, title, type, status: "queued", version: 1 });
});

app.get("/api/documents/:id", async (req, res) => {
  const documentResult = await pool.query(
    "SELECT id, doc_type AS type, title, created_at FROM documents WHERE id = $1",
    [req.params.id]
  );
  const document = documentResult.rows[0];
  if (!document) return res.status(404).json({ error: "Document not found." });

  const versionsResult = await pool.query(
    `SELECT v.id, v.version_number, v.original_filename, v.status, v.created_at,
            j.last_error, j.attempts
     FROM document_versions v LEFT JOIN extraction_jobs j ON j.version_id = v.id
     WHERE v.document_id = $1 ORDER BY v.version_number DESC`,
    [req.params.id]
  );
  const versions = versionsResult.rows;
  const latest = versions[0];
  const requested = req.query.version ? Number(req.query.version) : Number(latest?.version_number);
  const selected = versions.find((version: { version_number: number }) => version.version_number === requested);
  if (!selected) return res.status(404).json({ error: "Document version not found." });
  const versionDetail = await pool.query(
    "SELECT parsed_text FROM document_versions WHERE id = $1",
    [selected.id]
  );
  const valuesResult = await pool.query(
    `SELECT id, field_name, field_type, extracted_value, evidence, gap_reason,
            review_status, reviewed_value, reviewer_note, reviewed_at, carried_over,
            previous_version_value, previous_review_status, previous_reviewed_value, previous_note
     FROM extracted_values WHERE version_id = $1 ORDER BY created_at, field_name`,
    [selected.id]
  );
  const progress = await progressQuery(selected.id);
  const values = valuesResult.rows.map((value) => ({ ...value, current_value: valueForDisplay(value) }));
  res.json({
    document,
    currentVersion: Number(latest?.version_number || 0),
    version: { ...selected, parsed_text: versionDetail.rows[0]?.parsed_text || null },
    versions,
    values,
    progress: progress.rows[0]
  });
});

app.get("/api/documents/:id/progress", async (req, res) => {
  const version = await currentVersion(req.params.id);
  if (!version) return res.status(404).json({ error: "Document not found." });
  const progress = await progressQuery(version.id);
  res.json({ documentId: req.params.id, version: version.version_number, ...progress.rows[0] });
});

app.post("/api/documents/:id/versions", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a PDF file to upload." });
  validatePdf(req.file);
  const documentResult = await pool.query("SELECT id FROM documents WHERE id = $1", [req.params.id]);
  if (!documentResult.rows[0]) return res.status(404).json({ error: "Document not found." });
  const latest = await currentVersion(String(req.params.id));
  if (latest && ["queued", "extracting"].includes(latest.status)) {
    return res.status(409).json({ error: "Wait for the current version to finish before uploading another version." });
  }
  const versionNumber = Number(latest?.version_number || 0) + 1;
  const stored = await persistUpload(req.file, String(req.params.id), versionNumber);
  const versionId = randomUUID();
  await inTransaction(async (client) => {
    await client.query(
      `INSERT INTO document_versions (id, document_id, version_number, original_filename, file_path, status)
       VALUES ($1, $2, $3, $4, $5, 'queued')`,
      [versionId, req.params.id, versionNumber, stored.filename, stored.filepath]
    );
    await client.query("INSERT INTO extraction_jobs (id, version_id, status) VALUES ($1, $2, 'queued')", [randomUUID(), versionId]);
  });
  enqueueInBackground(versionId, "Version queue enqueue failed");
  res.status(202).json({ documentId: req.params.id, version: versionNumber, status: "queued" });
});

app.post("/api/documents/:id/retry", async (req, res) => {
  const latest = await currentVersion(req.params.id);
  if (!latest) return res.status(404).json({ error: "Document not found." });
  const requestedVersion = Number(req.query.version || req.body?.version || latest.version_number);
  const selected = await pool.query(
    `SELECT id, version_number, status FROM document_versions
     WHERE document_id = $1 AND version_number = $2`,
    [req.params.id, requestedVersion]
  );
  const failed = selected.rows[0];
  if (!failed) return res.status(404).json({ error: "Document version not found." });
  if (failed.status !== "failed") return res.status(409).json({ error: "Only a failed version can be retried." });
  await createExtractionJob(failed.id);
  await pool.query("UPDATE document_versions SET status = 'queued' WHERE id = $1", [failed.id]);
  enqueueInBackground(failed.id, "Retry queue enqueue failed");
  res.status(202).json({ documentId: req.params.id, version: failed.version_number, status: "queued" });
});

app.post("/api/values/:id/review", async (req, res) => {
  const action = req.body?.action;
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 1000) : null;
  const valueResult = await pool.query("SELECT * FROM extracted_values WHERE id = $1", [req.params.id]);
  const value = valueResult.rows[0];
  if (!value) return res.status(404).json({ error: "Extracted value not found." });
  if (action !== "approve" && action !== "correct") return res.status(400).json({ error: "Action must be approve or correct." });
  if (action === "approve" && value.extracted_value === null) {
    return res.status(400).json({ error: "This is a gap. Enter a correction to record a value." });
  }
  let reviewedValue = value.extracted_value;
  if (action === "correct") {
    const corrected = req.body?.value;
    if ((typeof corrected !== "string" && typeof corrected !== "number") || String(corrected).trim() === "") {
      return res.status(400).json({ error: "Provide a non-empty correction value." });
    }
    reviewedValue = corrected;
  }
  const reviewStatus = action === "approve" ? "approved" : "corrected";
  const updated = await pool.query(
    `UPDATE extracted_values
     SET review_status = $2, reviewed_value = $3::jsonb, reviewer_note = $4, reviewed_at = NOW()
     WHERE id = $1
     RETURNING id, review_status, reviewed_value, reviewer_note, reviewed_at`,
    [req.params.id, reviewStatus, JSON.stringify(reviewedValue), note]
  );
  res.json({ value: updated.rows[0] });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  void _next;
  const typed = error as Error & { status?: number; code?: string };
  const status = typed.status || (typed.code === "LIMIT_FILE_SIZE" ? 413 : 500);
  if (status >= 500) console.error("API request failed", error);
  res.status(status).json({ error: typed.message || "Unexpected server error." });
});

async function main(): Promise<void> {
  await migrate();
  if (String(process.env.SEED_FIXTURES || "true").toLowerCase() !== "false") await seedFixtures();
  const server = app.listen(apiPort, "0.0.0.0", () => console.info("API listening on port " + apiPort));
  const shutdown = async (): Promise<void> => {
    server.close();
    await extractionQueue.close();
    await redisConnection.quit();
    await pool.end();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch(async (error) => {
  console.error("API startup failed", error);
  await pool.end();
  process.exit(1);
});
