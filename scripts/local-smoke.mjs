import { Pool } from "pg";

const connectionString = process.env.PORTAL_READER_DATABASE_URL;
if (!connectionString)
  throw new Error("PORTAL_READER_DATABASE_URL is missing.");

const storagePort = Number(process.env.LOCAL_VERIFY_S3_PORT ?? 9090);
if (!Number.isInteger(storagePort) || storagePort < 1 || storagePort > 65535) {
  throw new Error(
    "Local verification storage port must be an integer between 1 and 65535.",
  );
}

const pool = new Pool({
  connectionString,
  max: 1,
  connectionTimeoutMillis: 5000,
});
try {
  const result = await pool.query(
    "SELECT current_user AS runtime_role, count(*)::integer AS projection_rows FROM public_read.approved_items",
  );
  const row = result.rows[0];
  if (row?.runtime_role !== "portal_reader" || row.projection_rows < 1) {
    throw new Error("Portal reader smoke query returned an unexpected result.");
  }
  // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- S3Mock is a disposable emulator bound to 127.0.0.1 and receives no credentials or product data.
  const storage = await fetch(`http://127.0.0.1:${storagePort}/favicon.ico`, {
    signal: AbortSignal.timeout(5000),
  });
  if (storage.status !== 200) {
    throw new Error(`S3Mock smoke endpoint returned HTTP ${storage.status}.`);
  }
  console.log(
    "Portal read-only projection and local S3Mock smoke checks passed.",
  );
} finally {
  await pool.end();
}
