import { execFileSync } from "node:child_process";

function psql(sql, role) {
  const prefix = role ? `SET ROLE ${role};\n` : "";
  try {
    execFileSync(
      "docker",
      ["exec", "-i", "pg-m07-repro", "psql", "-U", "db_migrator", "-d", "infobanglibali", "-v", "ON_ERROR_STOP=1", "-c", prefix + sql],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
    );
    console.log("OK  :", JSON.stringify(sql.slice(0, 90)));
  } catch (error) {
    console.log("FAIL:", JSON.stringify(sql.slice(0, 90)));
    console.log(String(error.stderr ?? error.message).split("\n").slice(0, 8).join("\n"));
  }
}

psql("SELECT to_regclass('private_core.article_revisions')", "core_owner");
psql(`CREATE OR REPLACE FUNCTION public_read.probe_fn()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public_read, private_core AS $$
BEGIN
  PERFORM 1 FROM private_core.article_revisions WHERE id = NEW.revision_id;
  RETURN NEW;
END; $$;`, "projection_owner");
