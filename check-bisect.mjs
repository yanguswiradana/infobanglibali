import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "infra/postgres/migrations/015-m07-public-projection.sql",
  "utf8",
);
// Naive split on semicolons at line ends outside dollar quotes is fragile;
// instead send cumulative prefixes to find the first failing prefix length.
const lines = sql.split("\n");
let lo = 1;
let hi = lines.length;
async function tryprefix(n) {
  const chunk = lines.slice(0, n).join("\n");
  const r = spawnSync(
    "docker",
    ["exec", "-i", "pg-m07-repro-test", "psql", "-U", "db_migrator", "-d", "infobanglibali", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", "-"],
    { input: chunk, encoding: "utf8" },
  );
  return r.status === 0 ? null : String(r.stderr).split("\n").slice(0, 4).join(" | ");
}
console.log("total lines:", lines.length);
