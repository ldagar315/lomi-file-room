import fs from "node:fs/promises";
import { PDFParse } from "pdf-parse";
import { randomUUID } from "node:crypto";
import { expectedFields } from "./config";
import { pool, inTransaction } from "./db";
import { buildValueRecords, PreviousValue } from "./core";
import { extractFields, LlmExtractionError, makePrompt } from "./llm";

interface VersionJob {
  id: string;
  document_id: string;
  version_number: number;
  doc_type: string;
  title: string;
  file_path: string;
  job_status: string;
}

export async function processExtraction(versionId: string, attemptsMade: number, maxAttempts: number): Promise<void> {
  const claim = await pool.query(
    `UPDATE extraction_jobs
     SET status = 'running', attempts = attempts + 1, started_at = NOW(), updated_at = NOW(), last_error = NULL
     WHERE version_id = $1 AND status IN ('queued', 'failed')
     RETURNING version_id`,
    [versionId]
  );
  if (claim.rowCount === 0) return;

  const versionResult = await pool.query<VersionJob>(
    `SELECT v.id, v.document_id, v.version_number, v.file_path, d.doc_type, d.title, j.status AS job_status
     FROM document_versions v
     JOIN documents d ON d.id = v.document_id
     JOIN extraction_jobs j ON j.version_id = v.id
     WHERE v.id = $1`,
    [versionId]
  );
  const version = versionResult.rows[0];
  if (!version) throw new Error("Document version was not found.");
  await pool.query("UPDATE document_versions SET status = 'extracting' WHERE id = $1", [versionId]);

  let prompt = "";
  try {
    const file = await fs.readFile(version.file_path);
    const parser = new PDFParse({ data: file });
    let documentText: string;
    try {
      const parsed = await parser.getText();
      documentText = parsed.text.trim();
    } finally {
      await parser.destroy();
    }
    if (!documentText) throw new Error("No readable text was found in the PDF.");
    await pool.query("UPDATE document_versions SET parsed_text = $2 WHERE id = $1", [versionId, documentText]);

    prompt = makePrompt(version.doc_type, documentText);
    await pool.query("UPDATE extraction_jobs SET prompt = $2, updated_at = NOW() WHERE version_id = $1", [versionId, prompt]);
    const extracted = await extractFields(version.doc_type, documentText, prompt);

    const previousResult = await pool.query<PreviousValue & { field_name: string }>(
      `SELECT ev.field_name, ev.extracted_value, ev.evidence, ev.review_status, ev.reviewed_value, ev.reviewer_note
       FROM extracted_values ev
       JOIN document_versions pv ON pv.id = ev.version_id
       WHERE pv.document_id = $1 AND pv.version_number < $2 AND pv.status = 'extracted'
       ORDER BY pv.version_number DESC`,
      [version.document_id, version.version_number]
    );
    const previous = new Map<string, PreviousValue>();
    for (const row of previousResult.rows) {
      if (!previous.has(row.field_name)) previous.set(row.field_name, row);
    }
    const fields = expectedFields[version.doc_type] || [];
    if (!fields.length) throw new Error("No extraction fields are configured for document type " + version.doc_type + ".");
    const records = buildValueRecords(fields, extracted.fields, documentText, previous);

    await inTransaction(async (client) => {
      for (const record of records) {
        await client.query(
          `INSERT INTO extracted_values (
             id, version_id, field_name, field_type, extracted_value, evidence, gap_reason,
             review_status, reviewed_value, reviewer_note, carried_over,
             previous_version_value, previous_review_status, previous_reviewed_value, previous_note
           ) VALUES (
             $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13, $14::jsonb, $15
           ) ON CONFLICT (version_id, field_name) DO NOTHING`,
          [
            record.id, versionId, record.field_name, record.field_type,
            record.extracted_value === null ? null : JSON.stringify(record.extracted_value),
            record.evidence, record.gap_reason, record.review_status,
            record.reviewed_value === null ? null : JSON.stringify(record.reviewed_value),
            record.reviewer_note, record.carried_over,
            record.previous_version_value === null ? null : JSON.stringify(record.previous_version_value),
            record.previous_review_status,
            record.previous_reviewed_value === null ? null : JSON.stringify(record.previous_reviewed_value),
            record.previous_note
          ]
        );
      }
      await client.query(
        `UPDATE extraction_jobs
         SET status = 'succeeded', raw_response = $2::jsonb, last_error = NULL, completed_at = NOW(), updated_at = NOW()
         WHERE version_id = $1`,
        [versionId, JSON.stringify(extracted.rawResponse)]
      );
      await client.query("UPDATE document_versions SET status = 'extracted' WHERE id = $1", [versionId]);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const retrying = attemptsMade + 1 < maxAttempts;
    const rawResponse = error instanceof LlmExtractionError && error.rawResponse
      ? JSON.stringify(error.rawResponse)
      : null;
    await pool.query(
      `UPDATE extraction_jobs
       SET status = $2, last_error = $3, prompt = COALESCE($4, prompt),
           raw_response = CASE WHEN $5::jsonb IS NULL THEN raw_response ELSE $5::jsonb END,
           updated_at = NOW()
       WHERE version_id = $1`,
      [versionId, retrying ? "queued" : "failed", message, prompt || null, rawResponse]
    );
    await pool.query(
      "UPDATE document_versions SET status = $2 WHERE id = $1",
      [versionId, retrying ? "queued" : "failed"]
    );
    throw error;
  }
}

export async function requeueDurableWork(): Promise<string[]> {
  const result = await pool.query<{ id: string }>(
    `UPDATE extraction_jobs
     SET status = 'queued', updated_at = NOW(), last_error = COALESCE(last_error, 'Recovered after worker interruption.')
     WHERE status = 'running' AND updated_at < NOW() - INTERVAL '90 seconds'
     RETURNING version_id AS id`
  );
  for (const row of result.rows) {
    await pool.query("UPDATE document_versions SET status = 'queued' WHERE id = $1", [row.id]);
  }
  const queued = await pool.query<{ id: string }>(
    "SELECT version_id AS id FROM extraction_jobs WHERE status = 'queued' ORDER BY updated_at"
  );
  return queued.rows.map((row) => row.id);
}

export async function createExtractionJob(versionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO extraction_jobs (id, version_id, status) VALUES ($1, $2, 'queued')
     ON CONFLICT (version_id) DO UPDATE SET status = 'queued', last_error = NULL, updated_at = NOW()`,
    [randomUUID(), versionId]
  );
}
