import { Queue } from "bullmq";
import IORedis from "ioredis";

export const redisConnection = new IORedis({
  host: process.env.REDIS_HOST || "localhost",
  port: Number(process.env.REDIS_PORT || 6379),
  maxRetriesPerRequest: null
});

export const extractionQueue = new Queue("document-extraction", { connection: redisConnection });

export async function enqueueExtraction(versionId: string): Promise<void> {
  await extractionQueue.add(
    "extract-document",
    { versionId },
    {
      jobId: "extract-" + versionId,
      attempts: 3,
      backoff: { type: "exponential", delay: 3_000 },
      removeOnComplete: true,
      removeOnFail: true
    }
  );
}
