import "./config";
import { Worker } from "bullmq";
import { migrate } from "./migrate";
import { pool } from "./db";
import { extractionQueue, enqueueExtraction, redisConnection } from "./queue";
import { processExtraction, requeueDurableWork } from "./extraction";

async function recoverQueuedJobs(): Promise<void> {
  const ids = await requeueDurableWork();
  for (const id of ids) await enqueueExtraction(id);
}

async function main(): Promise<void> {
  await migrate();
  await extractionQueue.waitUntilReady();
  await recoverQueuedJobs();

  const worker = new Worker(
    "document-extraction",
    async (job) => {
      const versionId = String(job.data.versionId);
      const maxAttempts = Number(job.opts.attempts || 1);
      const heartbeat = setInterval(() => {
        void pool.query(
          "UPDATE extraction_jobs SET updated_at = NOW() WHERE version_id = $1 AND status = 'running'",
          [versionId]
        ).catch((error) => console.error("Extraction heartbeat failed", error));
      }, 15_000);
      try {
        await processExtraction(versionId, job.attemptsMade, maxAttempts);
      } finally {
        clearInterval(heartbeat);
      }
    },
    { connection: redisConnection.duplicate(), concurrency: 3, lockDuration: 120_000 }
  );

  worker.on("completed", (job) => console.info("Extraction completed", job.data.versionId));
  worker.on("failed", (job, error) => console.error("Extraction attempt failed", job?.data.versionId, error.message));
  worker.on("error", (error) => console.error("Queue worker error", error));

  const recoveryTimer = setInterval(() => {
    void recoverQueuedJobs().catch((error) => console.error("Durable queue reconciliation failed", error));
  }, 15_000);

  const shutdown = async (): Promise<void> => {
    clearInterval(recoveryTimer);
    await worker.close();
    await extractionQueue.close();
    await redisConnection.quit();
    await pool.end();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  console.info("Extraction worker is ready.");
}

main().catch(async (error) => {
  console.error("Worker startup failed", error);
  await pool.end();
  process.exit(1);
});
