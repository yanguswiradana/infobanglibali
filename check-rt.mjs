import { execFileSync } from "node:child_process";

const target = process.argv[2] || "local";
const container = target === "fresh" ? "pg-m07-repro" : "infobanglibali-m00-postgres-1";
const sql = `SET ROLE projection_owner; CREATE OR REPLACE FUNCTION public_read.probe_rt2() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public_read, private_core AS $$ DECLARE r private_core.article_revisions%ROWTYPE; BEGIN RETURN NEW; END; $$; DROP FUNCTION public_read.probe_rt2();`;
try {
  execFileSync("docker", ["exec", "-i", container, "psql", "-U", "db_migrator", "-d", "infobanglibali", "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  console.log(target, "OK");
} catch (error) {
  console.log(target, "FAIL:", String(error.stderr ?? error.message).split("\n").slice(0, 3).join(" | "));
}
