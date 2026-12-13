import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool, type PoolClient } from "pg";
import { afterAll, describe, expect, it } from "vitest";

const runtimeRoles = [
  "portal_reader",
  "cms_runtime",
  "worker_publisher",
  "worker_media",
  "worker_notification",
  "analytics_ingest",
  "audit_writer",
  "integrity_reader",
] as const;
type RuntimeRole = (typeof runtimeRoles)[number];

const connectionVariables: Record<RuntimeRole, string> = {
  portal_reader: "PORTAL_READER_DATABASE_URL",
  cms_runtime: "CMS_RUNTIME_DATABASE_URL",
  worker_publisher: "WORKER_PUBLISHER_DATABASE_URL",
  worker_media: "WORKER_MEDIA_DATABASE_URL",
  worker_notification: "WORKER_NOTIFICATION_DATABASE_URL",
  analytics_ingest: "ANALYTICS_INGEST_DATABASE_URL",
  audit_writer: "AUDIT_WRITER_DATABASE_URL",
  integrity_reader: "INTEGRITY_READER_DATABASE_URL",
};
const runtimePools = new Map<RuntimeRole, Pool>();
const sqlStateEvidence: Array<{
  identity: string;
  operation: string;
  statement?: string;
  sqlstate?: string;
  result?: string;
  [detail: string]: unknown;
}> = [];
let catalogPool: Pool | undefined;
let migrationPool: Pool | undefined;
let testStartedAt = "";

function poolFor(role: RuntimeRole): Pool {
  const existing = runtimePools.get(role);
  if (existing) return existing;

  const environmentVariable = connectionVariables[role];
  const connectionString = process.env[environmentVariable];
  if (!connectionString) {
    throw new Error(
      `Missing ${environmentVariable}; run pnpm local:setup and start the local PostgreSQL service.`,
    );
  }

  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 1000,
  });
  runtimePools.set(role, pool);
  return pool;
}

function privilegedPool(): Pool {
  if (catalogPool) return catalogPool;
  const connectionString = process.env.ADMIN_DATABASE_URL;
  if (!connectionString)
    throw new Error(
      "Missing ADMIN_DATABASE_URL for catalog-only evidence collection.",
    );
  catalogPool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  return catalogPool;
}

function migrator(): Pool {
  if (migrationPool) return migrationPool;
  const connectionString = process.env.DB_MIGRATOR_DATABASE_URL;
  if (!connectionString)
    throw new Error(
      "Missing DB_MIGRATOR_DATABASE_URL for migration-identity checks.",
    );
  migrationPool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  return migrationPool;
}

async function expectDenied(
  role: RuntimeRole,
  operation: string,
  statement: string,
  parameters?: unknown[],
): Promise<void> {
  let caught: unknown;
  try {
    await poolFor(role).query(statement, parameters);
  } catch (error) {
    caught = error;
  }

  const sqlstate = (caught as { code?: string } | undefined)?.code;
  expect(sqlstate, `${role} should be denied for ${operation}`).toBe("42501");
  sqlStateEvidence.push({
    identity: role,
    operation,
    statement: statement.replace(/\s+/g, " ").trim(),
    sqlstate: sqlstate ?? "missing",
    result: "denied",
  });
}

async function expectMigratorDenied(
  operation: string,
  statement: string,
): Promise<void> {
  let caught: unknown;
  try {
    await migrator().query(statement);
  } catch (error) {
    caught = error;
  }

  const sqlstate = (caught as { code?: string } | undefined)?.code;
  expect(
    sqlstate,
    `db_migrator should be denied for ${operation} without SET ROLE`,
  ).toBe("42501");
  sqlStateEvidence.push({
    identity: "db_migrator",
    operation,
    statement: statement.replace(/\s+/g, " ").trim(),
    sqlstate: sqlstate ?? "missing",
    result: "denied",
  });
}

const migrationOwners = [
  { role: "core_owner", schema: "private_core", table: "boundary_rows" },
  { role: "ops_owner", schema: "ops", table: "publisher_jobs" },
  { role: "projection_owner", schema: "public_read", table: "approved_items" },
  { role: "audit_owner", schema: "audit", table: "events" },
  { role: "analytics_owner", schema: "analytics", table: "events" },
] as const;

const privilegeProbeMigrationPath =
  "infra/postgres/migrations/001-m00-privilege-probes.sql";
const privilegeProbeMigrationSql = readFileSync(
  path.resolve(privilegeProbeMigrationPath),
  "utf8",
);

async function applyPrivilegeProbeMigration(): Promise<
  Array<{ command: string; rowCount: number | null }>
> {
  const client: PoolClient = await migrator().connect();
  try {
    const result = await client.query(privilegeProbeMigrationSql);
    const statements = Array.isArray(result) ? result : [result];
    return statements.map(({ command, rowCount }) => ({ command, rowCount }));
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function removeDefaultAclProbes(): Promise<void> {
  const client = await migrator().connect();
  try {
    for (const owner of migrationOwners) {
      await client.query(`SET ROLE ${owner.role}`);
      await client.query(
        `DROP FUNCTION IF EXISTS ${owner.schema}.m00_default_acl_probe_function()`,
      );
      await client.query(
        `DROP TABLE IF EXISTS ${owner.schema}.m00_default_acl_probe`,
      );
      await client.query("RESET ROLE");
    }
  } finally {
    await client.query("RESET ROLE").catch(() => undefined);
    client.release();
  }
}

async function collectCatalogEvidence() {
  const pool = privilegedPool();
  const version = await pool.query(
    "SELECT current_setting('server_version') AS server_version",
  );
  const roleRows = await pool.query(
    `SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole,
            rolreplication, rolbypassrls, rolconnlimit
       FROM pg_catalog.pg_roles
      WHERE rolname = ANY($1::text[])
      ORDER BY rolname`,
    [
      [
        ...runtimeRoles,
        "db_migrator",
        ...migrationOwners.map(({ role }) => role),
      ],
    ],
  );
  const memberships = await pool.query(
    `SELECT member.rolname AS member, granted.rolname AS granted_role,
            membership.admin_option, membership.inherit_option, membership.set_option
       FROM pg_catalog.pg_auth_members AS membership
       JOIN pg_catalog.pg_roles AS member ON member.oid = membership.member
       JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
      WHERE member.rolname = ANY($1::text[])
      ORDER BY member.rolname, granted.rolname`,
    [[...runtimeRoles, "db_migrator"]],
  );
  const schemaGrants = await pool.query(
    `SELECT role_name, schema_name, has_schema_privilege(role_name, schema_name, 'USAGE') AS can_use,
            has_schema_privilege(role_name, schema_name, 'CREATE') AS can_create
       FROM (VALUES
         ${runtimeRoles
           .flatMap((_, index) => [
             `($${index * 10 + 1}::text, $${index * 10 + 2}::text)`,
             `($${index * 10 + 3}::text, $${index * 10 + 4}::text)`,
             `($${index * 10 + 5}::text, $${index * 10 + 6}::text)`,
             `($${index * 10 + 7}::text, $${index * 10 + 8}::text)`,
             `($${index * 10 + 9}::text, $${index * 10 + 10}::text)`,
           ])
           .join(",")}
       ) AS requested(role_name, schema_name)
      ORDER BY role_name, schema_name`,
    runtimeRoles.flatMap((role) =>
      ["private_core", "ops", "public_read", "audit", "analytics"].flatMap(
        (schema) => [role, schema],
      ),
    ),
  );
  const defaultAcls = await pool.query(
    `SELECT owner.rolname AS owner_role, namespace.nspname AS schema_name,
            acl.defaclobjtype AS object_type, acl.defaclacl::text AS default_acl
       FROM pg_catalog.pg_default_acl AS acl
       JOIN pg_catalog.pg_roles AS owner ON owner.oid = acl.defaclrole
       LEFT JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = acl.defaclnamespace
      WHERE owner.rolname = ANY($1::text[])
      ORDER BY owner.rolname, namespace.nspname, acl.defaclobjtype`,
    [migrationOwners.map(({ role }) => role)],
  );
  const grants = await pool.query(
    `SELECT grantee, table_schema, table_name, privilege_type
       FROM information_schema.role_table_grants
      WHERE grantee = ANY($1::text[])
        AND table_schema = ANY($2::text[])
      ORDER BY grantee, table_schema, table_name, privilege_type`,
    [
      [...runtimeRoles, "db_migrator"],
      ["private_core", "ops", "public_read", "audit", "analytics"],
    ],
  );

  return {
    serverVersion: version.rows[0]?.server_version,
    roles: roleRows.rows,
    memberships: memberships.rows,
    schemaPrivileges: schemaGrants.rows,
    defaultPrivileges: defaultAcls.rows,
    tableGrants: grants.rows,
    deniedOperationSqlstates: sqlStateEvidence,
  };
}

afterAll(async () => {
  const failures: unknown[] = [];
  try {
    if (migrationPool) await removeDefaultAclProbes();
    const evidence = await collectCatalogEvidence();
    expect(testStartedAt).not.toBe("");
    expect(evidence.serverVersion).toBe("18.7");
    expect(evidence.roles).toHaveLength(14);
    expect(evidence.memberships).toHaveLength(5);
    expect(evidence.schemaPrivileges).toHaveLength(40);
    expect(evidence.defaultPrivileges).toHaveLength(5);
    expect(evidence.tableGrants.length).toBeGreaterThan(0);
    expect(evidence.deniedOperationSqlstates).toHaveLength(212);
    expect(
      evidence.deniedOperationSqlstates.filter(
        (entry) => entry.sqlstate === "42501",
      ),
    ).toHaveLength(211);
    expect(
      evidence.deniedOperationSqlstates.some(
        (entry) =>
          entry.operation ===
            "idempotent synthetic privilege-probe migration rerun" &&
          entry.result === "passed",
      ),
    ).toBe(true);
    const evidenceDirectory = path.resolve("docs/development/evidence");
    mkdirSync(evidenceDirectory, { recursive: true });
    writeFileSync(
      path.join(evidenceDirectory, "M00_DATABASE_EVIDENCE.json"),
      `${JSON.stringify({ verifiedAt: testStartedAt, credentials: "redacted; values are not written", ...evidence }, null, 2)}\n`,
    );
  } catch (error) {
    failures.push(error);
  }

  const closed = await Promise.allSettled([
    ...[...runtimePools.values()].map((pool) => pool.end()),
    ...(catalogPool ? [catalogPool.end()] : []),
    ...(migrationPool ? [migrationPool.end()] : []),
  ]);
  for (const result of closed) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "M00 evidence or database cleanup failed",
    );
  }
});

describe("M00 PostgreSQL runtime identities", () => {
  it("has exactly scoped login attributes and no runtime role memberships", async () => {
    const pool = privilegedPool();
    const runtimeRolesResult = await pool.query(
      `SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole,
              rolreplication, rolbypassrls
         FROM pg_catalog.pg_roles
        WHERE rolname = ANY($1::text[])`,
      [[...runtimeRoles, "db_migrator"]],
    );
    expect(runtimeRolesResult.rows).toHaveLength(9);
    expect(
      runtimeRolesResult.rows.every(
        (role) =>
          role.rolcanlogin === true &&
          role.rolinherit === false &&
          role.rolsuper === false &&
          role.rolcreatedb === false &&
          role.rolcreaterole === false &&
          role.rolreplication === false &&
          role.rolbypassrls === false,
      ),
    ).toBe(true);

    const runtimeMemberships = await pool.query(
      `SELECT member.rolname, granted.rolname AS granted_role,
              membership.admin_option, membership.inherit_option, membership.set_option
         FROM pg_catalog.pg_auth_members AS membership
         JOIN pg_catalog.pg_roles AS member ON member.oid = membership.member
         JOIN pg_catalog.pg_roles AS granted ON granted.oid = membership.roleid
        WHERE member.rolname = ANY($1::text[])`,
      [[...runtimeRoles, "db_migrator"]],
    );
    const migrationMemberships = runtimeMemberships.rows.filter(
      (membership) => membership.rolname === "db_migrator",
    );
    expect(migrationMemberships).toHaveLength(5);
    expect(
      migrationMemberships.every(
        (membership) =>
          membership.admin_option === false &&
          membership.inherit_option === false &&
          membership.set_option === true,
      ),
    ).toBe(true);
    expect(
      runtimeMemberships.rows.filter(
        (membership) => membership.rolname !== "db_migrator",
      ),
    ).toEqual([]);

    const ownerRoles = await pool.query(
      `SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
         FROM pg_catalog.pg_roles
        WHERE rolname = ANY($1::text[])`,
      [migrationOwners.map(({ role }) => role)],
    );
    expect(ownerRoles.rows).toHaveLength(5);
    expect(
      ownerRoles.rows.every(
        (role) =>
          role.rolcanlogin === false &&
          role.rolinherit === false &&
          role.rolsuper === false &&
          role.rolcreatedb === false &&
          role.rolcreaterole === false &&
          role.rolbypassrls === false,
      ),
    ).toBe(true);
  });

  it("connects with the portal_reader identity through Drizzle and reads only the published projection", async () => {
    testStartedAt = new Date().toISOString();
    const pool = poolFor("portal_reader");
    const db = drizzle(pool);
    const result = await db.execute(
      sql`SELECT current_user AS runtime_role, count(*)::integer AS row_count FROM public_read.approved_items`,
    );
    const row = result.rows[0] as
      { runtime_role: string; row_count: number } | undefined;
    expect(row).toEqual({ runtime_role: "portal_reader", row_count: 1 });
  });

  it("denies portal access to private, operational, write, sequence, function, DDL, temp, and role-escalation capabilities", async () => {
    const role: RuntimeRole = "portal_reader";
    await expectDenied(
      role,
      "private schema read",
      "SELECT fixture_value FROM private_core.boundary_rows",
    );
    await expectDenied(
      role,
      "ops schema read",
      "SELECT job_state FROM ops.publisher_jobs",
    );
    await expectDenied(
      role,
      "projection insert",
      "INSERT INTO public_read.approved_items (title) VALUES ('unauthorized')",
    );
    await expectDenied(
      role,
      "projection update",
      "UPDATE public_read.approved_items SET title = 'unauthorized' WHERE id = 1",
    );
    await expectDenied(
      role,
      "projection delete",
      "DELETE FROM public_read.approved_items WHERE id = 1",
    );
    await expectDenied(
      role,
      "projection truncate",
      "TRUNCATE TABLE public_read.approved_items",
    );
    await expectDenied(
      role,
      "projection sequence",
      "SELECT nextval('public_read.approved_items_id_seq')",
    );
    await expectDenied(
      role,
      "application function execution",
      "SELECT public_read.apply_fixture_projection(1, 'unauthorized')",
    );
    await expectDenied(
      role,
      "unapproved projection relation",
      "SELECT * FROM public_read.approved_manifest",
    );
    await expectDenied(
      role,
      "DDL in public_read",
      "CREATE TABLE public_read.portal_ddl_probe (id integer)",
    );
    await expectDenied(
      role,
      "temporary table",
      "CREATE TEMP TABLE portal_temp_probe (id integer)",
    );
    await expectDenied(
      role,
      "public schema access",
      "SELECT * FROM public.pg_tables",
    );
    await expectDenied(role, "SET ROLE owner", "SET ROLE core_owner");
    await expectDenied(
      role,
      "role impersonation",
      "SET SESSION AUTHORIZATION m00_admin",
    );
  });

  it("grants cms_runtime fixture CRUD and projection reads without audit mutation or publication writes", async () => {
    const pool = poolFor("cms_runtime");
    const created = await pool.query(
      "INSERT INTO private_core.boundary_rows (fixture_value) VALUES ($1) RETURNING id",
      ["cms synthetic row"],
    );
    const id = created.rows[0]?.id as string;
    await expect(
      pool.query(
        "SELECT fixture_value FROM private_core.boundary_rows WHERE id = $1",
        [id],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        "UPDATE private_core.boundary_rows SET fixture_value = $1 WHERE id = $2",
        ["updated synthetic row", id],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query("DELETE FROM private_core.boundary_rows WHERE id = $1", [id]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query("SELECT title FROM public_read.approved_items WHERE id = 1"),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "cms_runtime",
      "direct projection update",
      "UPDATE public_read.approved_items SET title = 'unauthorized' WHERE id = 1",
    );
    await expectDenied(
      "cms_runtime",
      "direct projection insert",
      "INSERT INTO public_read.approved_items (title) VALUES ('unauthorized')",
    );
    await expectDenied(
      "cms_runtime",
      "audit history update",
      "UPDATE audit.events SET event_kind = 'changed' WHERE id = 1",
    );
    await expectDenied(
      "cms_runtime",
      "DDL in private schema",
      "CREATE TABLE private_core.cms_ddl_probe (id integer)",
    );
    await expectDenied("cms_runtime", "SET ROLE owner", "SET ROLE core_owner");
  });

  it("grants worker_publisher a scoped queue and projection command, without direct projection writes", async () => {
    const pool = poolFor("worker_publisher");
    await expect(
      pool.query("SELECT job_state FROM ops.publisher_jobs WHERE id = 1"),
    ).resolves.toMatchObject({ rowCount: 1 });
    const inserted = await pool.query(
      "INSERT INTO ops.publisher_jobs (job_state) VALUES ('queued') RETURNING id",
    );
    expect(inserted.rowCount).toBe(1);
    const insertedId = inserted.rows[0]?.id as string;
    await expect(
      pool.query(
        "UPDATE ops.publisher_jobs SET job_state = 'claimed' WHERE id = $1",
        [insertedId],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    const published = await pool.query(
      "SELECT public_read.apply_fixture_projection($1, $2) AS updated",
      [1, "M00 publisher synthetic update"],
    );
    expect(published.rows[0]?.updated).toBe(true);
    await expect(
      poolFor("portal_reader").query(
        "SELECT title FROM public_read.approved_items WHERE id = 1",
      ),
    ).resolves.toMatchObject({
      rows: [{ title: "M00 publisher synthetic update" }],
    });
    await expectDenied(
      "worker_publisher",
      "direct projection update",
      "UPDATE public_read.approved_items SET title = 'unauthorized' WHERE id = 1",
    );
    await expectDenied(
      "worker_publisher",
      "media queue access",
      "SELECT * FROM ops.media_jobs",
    );
    await expectDenied(
      "worker_publisher",
      "private data access",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectDenied(
      "worker_publisher",
      "DDL in ops schema",
      "CREATE TABLE ops.publisher_ddl_probe (id integer)",
    );
    await expectDenied(
      "worker_publisher",
      "SET ROLE owner",
      "SET ROLE ops_owner",
    );
  });

  it("grants worker_media only its media job queue", async () => {
    const pool = poolFor("worker_media");
    await expect(
      pool.query(
        "SELECT job_state, synthetic_asset_ref FROM ops.media_jobs WHERE id = 1",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        "UPDATE ops.media_jobs SET job_state = 'processed' WHERE id = 1",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "worker_media",
      "publisher queue access",
      "SELECT * FROM ops.publisher_jobs",
    );
    await expectDenied(
      "worker_media",
      "notification queue access",
      "SELECT * FROM ops.notification_jobs",
    );
    await expectDenied(
      "worker_media",
      "private data access",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectDenied(
      "worker_media",
      "projection write",
      "UPDATE public_read.approved_items SET title = 'unauthorized' WHERE id = 1",
    );
    await expectDenied(
      "worker_media",
      "DDL in ops schema",
      "CREATE TABLE ops.media_ddl_probe (id integer)",
    );
    await expectDenied("worker_media", "SET ROLE owner", "SET ROLE ops_owner");
  });

  it("grants worker_notification only its minimal delivery queue", async () => {
    const pool = poolFor("worker_notification");
    await expect(
      pool.query(
        "SELECT job_state, synthetic_recipient_ref FROM ops.notification_jobs WHERE id = 1",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query(
        "UPDATE ops.notification_jobs SET job_state = 'sent' WHERE id = 1",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "worker_notification",
      "media queue access",
      "SELECT * FROM ops.media_jobs",
    );
    await expectDenied(
      "worker_notification",
      "publisher queue access",
      "SELECT * FROM ops.publisher_jobs",
    );
    await expectDenied(
      "worker_notification",
      "private content access",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectDenied(
      "worker_notification",
      "projection write",
      "UPDATE public_read.approved_items SET title = 'unauthorized' WHERE id = 1",
    );
    await expectDenied(
      "worker_notification",
      "DDL in ops schema",
      "CREATE TABLE ops.notification_ddl_probe (id integer)",
    );
    await expectDenied(
      "worker_notification",
      "SET ROLE owner",
      "SET ROLE ops_owner",
    );
  });

  it("makes analytics_ingest insert-only and isolated from projections and private data", async () => {
    const pool = poolFor("analytics_ingest");
    await expect(
      pool.query(
        "INSERT INTO analytics.events (event_kind) VALUES ('synthetic-view')",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "analytics_ingest",
      "analytics event read",
      "SELECT * FROM analytics.events",
    );
    await expectDenied(
      "analytics_ingest",
      "analytics event update",
      "UPDATE analytics.events SET event_kind = 'changed' WHERE id = 1",
    );
    await expectDenied(
      "analytics_ingest",
      "analytics event delete",
      "DELETE FROM analytics.events WHERE id = 1",
    );
    await expectDenied(
      "analytics_ingest",
      "analytics event truncate",
      "TRUNCATE TABLE analytics.events",
    );
    await expectDenied(
      "analytics_ingest",
      "projection write",
      "INSERT INTO public_read.approved_items (title) VALUES ('unauthorized')",
    );
    await expectDenied(
      "analytics_ingest",
      "private content read",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectDenied(
      "analytics_ingest",
      "DDL in analytics schema",
      "CREATE TABLE analytics.ingest_ddl_probe (id integer)",
    );
    await expectDenied(
      "analytics_ingest",
      "SET ROLE owner",
      "SET ROLE analytics_owner",
    );
  });

  it("makes audit_writer append-only with no read or mutation path", async () => {
    const pool = poolFor("audit_writer");
    await expect(
      pool.query(
        "INSERT INTO audit.events (event_kind) VALUES ('synthetic-audit-event')",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query("SELECT nextval('audit.events_id_seq')"),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "audit_writer",
      "audit history read",
      "SELECT * FROM audit.events",
    );
    await expectDenied(
      "audit_writer",
      "audit update",
      "UPDATE audit.events SET event_kind = 'changed' WHERE id = 1",
    );
    await expectDenied(
      "audit_writer",
      "audit delete",
      "DELETE FROM audit.events WHERE id = 1",
    );
    await expectDenied(
      "audit_writer",
      "audit truncate",
      "TRUNCATE TABLE audit.events",
    );
    await expectDenied(
      "audit_writer",
      "private content read",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectDenied(
      "audit_writer",
      "DDL in audit schema",
      "CREATE TABLE audit.writer_ddl_probe (id integer)",
    );
    await expectDenied(
      "audit_writer",
      "SET ROLE owner",
      "SET ROLE audit_owner",
    );
  });

  it("limits integrity_reader to approved projection and manifest reads", async () => {
    const pool = poolFor("integrity_reader");
    await expect(
      pool.query("SELECT title FROM public_read.approved_items"),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      pool.query("SELECT manifest_digest FROM public_read.approved_manifest"),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "integrity_reader",
      "private data read",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectDenied(
      "integrity_reader",
      "ops data read",
      "SELECT * FROM ops.publisher_jobs",
    );
    await expectDenied(
      "integrity_reader",
      "projection write",
      "UPDATE public_read.approved_items SET title = 'unauthorized' WHERE id = 1",
    );
    await expectDenied(
      "integrity_reader",
      "DDL in public_read",
      "CREATE TABLE public_read.integrity_ddl_probe (id integer)",
    );
    await expectDenied(
      "integrity_reader",
      "SET ROLE owner",
      "SET ROLE projection_owner",
    );
  });

  it("keeps db_migrator separate from runtime access and permits only explicit owner SET ROLE for DDL", async () => {
    await expectMigratorDenied(
      "private table read without SET ROLE",
      "SELECT * FROM private_core.boundary_rows",
    );
    await expectMigratorDenied(
      "projection read without SET ROLE",
      "SELECT * FROM public_read.approved_items",
    );
    await expectMigratorDenied(
      "temporary table",
      "CREATE TEMP TABLE migrator_temp_probe (id integer)",
    );

    const memberships = await migrator().query(
      "SELECT pg_has_role(current_user, 'core_owner', 'MEMBER') AS member, " +
        "pg_has_role(current_user, 'core_owner', 'USAGE') AS inherits, " +
        "pg_has_role(current_user, 'core_owner', 'SET') AS can_set",
    );
    expect(memberships.rows[0]).toEqual({
      member: true,
      inherits: false,
      can_set: true,
    });

    const migrationStatements = privilegeProbeMigrationSql
      .split(";")
      .map((statement) => statement.replace(/--[^\n]*/g, "").trim())
      .filter(Boolean);
    const firstRun = await applyPrivilegeProbeMigration();
    const secondRun = await applyPrivilegeProbeMigration();
    expect(migrationStatements).toHaveLength(20);
    expect(firstRun).toHaveLength(20);
    expect(secondRun).toEqual(firstRun);
    for (const role of runtimeRoles) {
      await expectDenied(role, "SET ROLE core_owner", "SET ROLE core_owner");
      await expectDenied(
        role,
        "temporary table",
        "CREATE TEMP TABLE runtime_temp_probe (id integer)",
      );
    }
    sqlStateEvidence.push({
      identity: "db_migrator",
      operation: "idempotent synthetic privilege-probe migration rerun",
      statement: privilegeProbeMigrationPath,
      migrationSha256: createHash("sha256")
        .update(privilegeProbeMigrationSql)
        .digest("hex"),
      migrationStatements,
      firstRun,
      secondRun,
      result: "passed",
    });
  });

  it("denies every runtime identity access to new, ungranted owner objects", async () => {
    for (const role of runtimeRoles) {
      for (const { schema } of migrationOwners) {
        await expectDenied(
          role,
          `future table read in ${schema}`,
          `SELECT * FROM ${schema}.m00_default_acl_probe`,
        );
        await expectDenied(
          role,
          `future sequence use in ${schema}`,
          `SELECT nextval('${schema}.m00_default_acl_probe_id_seq')`,
        );
        await expectDenied(
          role,
          `future application function execution in ${schema}`,
          `SELECT ${schema}.m00_default_acl_probe_function()`,
        );
      }
      if (role !== "worker_publisher") {
        await expectDenied(
          role,
          "unapproved projection command",
          "SELECT public_read.apply_fixture_projection(1, 'unauthorized')",
        );
      }
    }
  });

  it("keeps the M07 public projection isolated from private_core and ops", async () => {
    // The probes below need the 015–018 relations; apply the supported
    // migration command (idempotent on populated databases).
    const { applyMigrationsToLatest } = await import(
      "../packages/db/src/server.js"
    );
    await applyMigrationsToLatest(migrator(), {
      verifyRevision: (await import("../packages/auth/src/service.js"))
        .verifyArticleRevisionIntegrity,
    });

    // portal_reader reads ONLY the public projection; private_core/ops are
    // invisible (no USAGE) and writes are denied. Row counts vary with
    // shared-DB leftovers, so the allowed read only asserts success.
    await expect(
      poolFor("portal_reader").query(
        "SELECT count(*)::text AS n FROM public_read.published_articles",
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expectDenied(
      "portal_reader",
      "private article revisions access",
      "SELECT * FROM private_core.article_revisions",
    );
    await expectDenied(
      "portal_reader",
      "ops queue access",
      "SELECT * FROM ops.publisher_jobs",
    );
    await expectDenied(
      "portal_reader",
      "public projection write",
      "INSERT INTO public_read.published_articles (article_id, revision_id, revision_no, sealed_digest, payload) VALUES (gen_random_uuid(), gen_random_uuid(), 1, 'unauthorized', '{}'::jsonb)",
    );

    // worker_publisher revalidates but never deletes or writes curation.
    await expectDenied(
      "worker_publisher",
      "public media delete",
      "DELETE FROM public_read.published_media",
    );
    await expectDenied(
      "worker_publisher",
      "curation write",
      "INSERT INTO private_core.curation_queues (desk_scope_key, mode) VALUES ('desk:bangli', 'manual')",
    );
    await expectDenied(
      "worker_publisher",
      "preview grant delete",
      "DELETE FROM private_core.preview_grants",
    );

    // cms_runtime writes flow through services; destructive and
    // variant-immutable paths stay denied.
    await expectDenied(
      "cms_runtime",
      "media asset delete",
      "DELETE FROM private_core.media_assets",
    );
    await expectDenied(
      "cms_runtime",
      "media variant insert",
      "INSERT INTO private_core.media_variants (id, asset_id) VALUES (gen_random_uuid(), gen_random_uuid())",
    );
    await expectDenied(
      "cms_runtime",
      "navigation delete",
      "DELETE FROM private_core.navigation_entries",
    );
  });
});
