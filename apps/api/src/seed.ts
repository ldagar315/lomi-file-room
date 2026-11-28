import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { repoRoot } from "./config";
import { pool, inTransaction } from "./db";
import { enqueueExtraction } from "./queue";

interface ManifestDocument {
  id: string;
  type: string;
  title: string;
  versions: Array<{ version: number; file: string }>;
}

export async function seedFixtures(): Promise<void> {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "fixtures/documents.json"), "utf8")) as ManifestDocument[];
  for (const document of manifest) {
    await pool.query(
      "INSERT INTO documents (id, doc_type, title) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [document.id, document.type, document.title]
    );
    const source = document.versions.find((version) => version.version === 1);
    if (!source) continue;
    const filePath = path.join(repoRoot, "fixtures", source.file);
    if (!fs.existsSync(filePath)) continue;
    const versionId = "seed-" + document.id + "-v1";
    await inTransaction(async (client) => {
      await client.query(
        `INSERT INTO document_versions (id, document_id, version_number, original_filename, file_path, status)
         VALUES ($1, $2, 1, $3, $4, 'queued') ON CONFLICT (document_id, version_number) DO NOTHING`,
        [versionId, document.id, path.basename(source.file), filePath]
      );
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM document_versions WHERE document_id = $1 AND version_number = 1",
        [document.id]
      );
      const actualVersionId = existing.rows[0].id;
      await client.query(
        `INSERT INTO extraction_jobs (id, version_id, status) VALUES ($1, $2, 'queued')
         ON CONFLICT (version_id) DO NOTHING`,
        [randomUUID(), actualVersionId]
      );
    });
    const version = await pool.query<{ id: string; job_status: string }>(
      `SELECT v.id, j.status AS job_status
       FROM document_versions v JOIN extraction_jobs j ON j.version_id = v.id
       WHERE v.document_id = $1 AND v.version_number = 1`,
      [document.id]
    );
    if (version.rows[0]?.job_status === "queued") {
      void enqueueExtraction(version.rows[0].id).catch((error) => {
        console.error("Fixture job remains durable in Postgres and will be recovered", error);
      });
    }
  }
}
