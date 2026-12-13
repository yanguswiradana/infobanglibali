import { execFileSync } from "node:child_process";

function tryCreate(name, body) {
  const sql = `SET ROLE projection_owner; CREATE OR REPLACE FUNCTION public_read.${name}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public_read, private_core AS $$ ${body} $$; DROP FUNCTION public_read.${name}();`;
  try {
    execFileSync("docker", ["exec", "-i", "pg-m07-repro", "psql", "-U", "db_migrator", "-d", "infobanglibali", "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    console.log("OK  :", name);
  } catch (error) {
    const msg = String(error.stderr ?? error.message).split("\n").slice(0, 4).join(" | ");
    console.log("FAIL:", name, "--", msg.slice(0, 160));
  }
}

tryCreate("p1", "BEGIN RETURN NEW; END;");
tryCreate("p2", "DECLARE r private_core.article_revisions%ROWTYPE; BEGIN RETURN NEW; END;");
tryCreate("p3", "DECLARE x text; BEGIN SELECT r.sealed_digest INTO x FROM private_core.article_revisions r LIMIT 1; RETURN NEW; END;");
tryCreate("p4", "DECLARE r private_core.article_revisions%ROWTYPE; BEGIN SELECT * INTO r FROM private_core.article_revisions WHERE id = NEW.revision_id; RETURN NEW; END;");
