import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const envPath = resolve(".env.local");
if (existsSync(envPath)) {
  console.log(".env.local already exists; leaving local values unchanged.");
  process.exit(0);
}

const roles = [
  "PORTAL_READER",
  "CMS_RUNTIME",
  "WORKER_PUBLISHER",
  "WORKER_MEDIA",
  "WORKER_NOTIFICATION",
  "ANALYTICS_INGEST",
  "AUDIT_WRITER",
  "INTEGRITY_READER",
  "DB_MIGRATOR",
];
const values = [
  ["POSTGRES_PASSWORD", randomBytes(32).toString("hex")],
  ...roles.map((role) => [`${role}_PASSWORD`, randomBytes(32).toString("hex")]),
];
const secretValues = new Map(values);
for (const [role, variable] of roles.map((role) => [
  role,
  `${role}_PASSWORD`,
])) {
  const password = secretValues.get(variable);
  const username = role.toLowerCase();
  values.push([
    `${role}_DATABASE_URL`,
    `postgresql://${username}:${password}@127.0.0.1:54329/infobanglibali?application_name=ibb-m00-${username}`,
  ]);
}
values.push(["ADMIN_DATABASE_URL", ""]);
const adminPassword = secretValues.get("POSTGRES_PASSWORD");
values[values.length - 1][1] =
  `postgresql://m00_admin:${adminPassword}@127.0.0.1:54329/infobanglibali?application_name=ibb-m00-catalog-tests`;
values.push(["POSTGRES_PORT", "54329"]);
values.push(["S3MOCK_ENDPOINT", "http://127.0.0.1:9090"]);

writeFileSync(
  envPath,
  `${values.map(([key, value]) => `${key}=${value}`).join("\n")}\n`,
  { mode: 0o600, flag: "wx" },
);
console.log(
  "Generated .env.local with random local-only credentials (values are not displayed).",
);
