import { readFileSync } from "node:fs";
import { Pool } from "pg";

const pool = new Pool({
  connectionString: process.env.DB_MIGRATOR_DATABASE_URL,
  max: 1,
});
const sql = readFileSync(
  "infra/postgres/migrations/015-m07-public-projection.sql",
  "utf8",
);
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query(sql);
  console.log("015 full DDL OK on shared DB");
  await client.query("ROLLBACK");
} catch (error) {
  console.log("015 FAIL:", error);
  await client.query("ROLLBACK").catch(() => undefined);
} finally {
  await client.query("RESET ROLE").catch(() => undefined);
  client.release();
  await pool.end();
}
