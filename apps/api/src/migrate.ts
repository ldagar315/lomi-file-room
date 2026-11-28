import fs from "node:fs";
import path from "node:path";
import { pool, waitForDatabase } from "./db";

export async function migrate(): Promise<void> {
  await waitForDatabase();
  const sql = fs.readFileSync(path.resolve(__dirname, "../migrations/001_init.sql"), "utf8");
  await pool.query(sql);
}
