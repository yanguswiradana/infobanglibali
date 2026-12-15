const roleUrls = [
  "PORTAL_READER_DATABASE_URL",
  "CMS_RUNTIME_DATABASE_URL",
  "WORKER_PUBLISHER_DATABASE_URL",
  "WORKER_MEDIA_DATABASE_URL",
  "WORKER_NOTIFICATION_DATABASE_URL",
  "ANALYTICS_INGEST_DATABASE_URL",
  "AUDIT_WRITER_DATABASE_URL",
  "INTEGRITY_READER_DATABASE_URL",
  "DB_MIGRATOR_DATABASE_URL",
];

export const scopeVariables = Object.freeze({
  portal: ["PORTAL_READER_DATABASE_URL"],
  cms: ["CMS_RUNTIME_DATABASE_URL"],
  "worker-publisher": ["WORKER_PUBLISHER_DATABASE_URL"],
  "worker-media": ["WORKER_MEDIA_DATABASE_URL"],
  "worker-notification": ["WORKER_NOTIFICATION_DATABASE_URL"],
  "analytics-ingest": ["ANALYTICS_INGEST_DATABASE_URL"],
  "audit-writer": ["AUDIT_WRITER_DATABASE_URL"],
  "integrity-reader": ["INTEGRITY_READER_DATABASE_URL"],
  migration: ["DB_MIGRATOR_DATABASE_URL"],
  "database-test": [...roleUrls, "ADMIN_DATABASE_URL"],
  "m01-test": [
    "PORTAL_READER_DATABASE_URL",
    "CMS_RUNTIME_DATABASE_URL",
    "WORKER_PUBLISHER_DATABASE_URL",
    "WORKER_MEDIA_DATABASE_URL",
    "AUDIT_WRITER_DATABASE_URL",
    "INTEGRITY_READER_DATABASE_URL",
    "ANALYTICS_INGEST_DATABASE_URL",
    "DB_MIGRATOR_DATABASE_URL",
  ],
  smoke: ["PORTAL_READER_DATABASE_URL", "S3MOCK_ENDPOINT"],
});

const isCredentialKey = (key) =>
  key === "DATABASE_URL" ||
  key === "PGPASSWORD" ||
  key.endsWith("_DATABASE_URL") ||
  key.endsWith("_PASSWORD");

export function assertAuthorizedScopeCommand(scope, command, args) {
  if (
    scope === "database-test" &&
    !(
      command === "node" &&
      args.length === 3 &&
      args[0] === "node_modules/vitest/vitest.mjs" &&
      args[1] === "run" &&
      args[2] === "tests/database-privileges.test.ts"
    )
  ) {
    throw new Error(
      "Administrative local credentials are limited to the M00 database privilege suite.",
    );
  }
}

export function selectLocalEnvironment(
  scope,
  parentEnvironment,
  localEnvironment,
) {
  const allowed = scopeVariables[scope];
  if (!allowed) throw new Error(`Unknown local credential scope: ${scope}`);
  const environment = Object.fromEntries(
    Object.entries(parentEnvironment).filter(([key]) => !isCredentialKey(key)),
  );
  for (const key of allowed) {
    if (!localEnvironment[key])
      throw new Error(`Missing local ${key} for ${scope}`);
    environment[key] = localEnvironment[key];
  }
  return environment;
}
