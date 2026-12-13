import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const dir = "infra/postgres/migrations";
const files = readdirSync(dir)
  .filter((n) => /^\d{3}-.*\.sql$/.test(n))
  .sort()
  .filter((n) => n <= "015-m07-public-projection.sql");
const port = process.argv[2] || "45461";
for (const file of files) {
  const sql = readFileSync(path.join(dir, file), "utf8");
  try {
    execFileSync(
      "docker",
      [
        "exec",
        "-i",
        "pg-m07-repro",
        "psql",
        "-U",
        "db_migrator",
        "-d",
        "infobanglibali",
        "-v",
        "ON_ERROR_STOP=1",
        "--single-transaction",
        "-f",
        "-",
      ],
      { input: sql, stdio: ["pipe", "ignore", "pipe"], encoding: "utf8" },
    );
    console.log("applied", file);
  } catch (error) {
    console.log("FAILED", file);
    console.log(String(error.stderr ?? error.message).split("\n").slice(0, 12).join("\n"));
    process.exitCode = 1;
    break;
  }
}
