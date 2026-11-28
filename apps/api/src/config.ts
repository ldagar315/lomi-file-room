import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export const repoRoot = path.resolve(__dirname, "../../..");
const configuredUploadDir = process.env.UPLOAD_DIR || path.join(repoRoot, "data/uploads");
export const uploadDir = path.isAbsolute(configuredUploadDir)
  ? configuredUploadDir
  : path.resolve(repoRoot, configuredUploadDir);
export const apiPort = Number(process.env.API_PORT || 4000);
export const llmProvider = process.env.LLM_PROVIDER || "openai";
export const openAiModel = process.env.OPENAI_MODEL || "gpt-4o-mini";

export const expectedFields = JSON.parse(fs.readFileSync(path.join(repoRoot, "fixtures/expected-fields.json"), "utf8")) as Record<
  string,
  Array<{ field: string; type: string }>
>;
