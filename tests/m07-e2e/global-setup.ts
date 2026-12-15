import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";

/**
 * M07 browser E2E provisioning.
 *
 * Mirrors tests/m05m06-e2e/global-setup.ts with a distinct port block
 * (CMS 3213, worker 4213, scanner 5313, portal 3214) and migrations 002–018.
 */
const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const runtimeDir = path.join(repoRoot, ".e2e");
const runtimeFile = path.join(runtimeDir, "m07-runtime.json");
const migrationsDir = path.join(repoRoot, "infra/postgres/migrations");
const evidenceDir = path.join(repoRoot, "docs/development/evidence/m07");

const POSTGRES_IMAGE =
  "postgres:18.7-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71";
const S3MOCK_IMAGE =
  "adobe/s3mock:5.2.3@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92";
const CMS_PORT = 3213;
const PORTAL_PORT = 3214;
const WORKER_PORT = 4213;
const SCANNER_PORT = 5313;

/** M07 requires every migration from 002 through 019. */
const REQUIRED_MIGRATIONS = [
  "002-m01-auth-rbac.sql",
  "003-m03-article-studio.sql",
  "004-m03-integrity-hardening.sql",
  "005-m04-seal-and-ancestry.sql",
  "006-m04-assignments-reviews.sql",
  "007-m04-approvals.sql",
  "008-m04-schedules-freeze.sql",
  "009-m04-publication.sql",
  "010-m04-approval-uniqueness.sql",
  "011-m05-media.sql",
  "012-m06-taxonomy.sql",
  "013-m06-classification.sql",
  "014-m06-seal-extension.sql",
  "015-m07-public-projection.sql",
  "016-m07-curation.sql",
  "017-m07-payload-integrity.sql",
  "018-m07-preview-breaking.sql",
  "019-m07-serve-integrity.sql",
  "020-b4-00-layout-approval.sql",
  "021-b4-00-incident-and-comparator.sql",
  "022-b4-00-breaking-expiry.sql",
  "023-m08-legal-and-intake.sql",
  "024-m08-author-profiles-and-corrections.sql",
  "025-m09-search-fts-trgm.sql",
  "026-m10-advertising.sql",
  "027-m11-ops-analytics.sql",
  "028-m12-integrity-monitoring.sql",
];

const buckets = {
  quarantine: "ibb-e2e-quarantine",
  originals: "ibb-e2e-originals",
  variants: "ibb-e2e-variants",
};

type ActorName = "owner" | "admin1" | "admin2" | "staff1" | "staff2";

interface ActorSeed {
  name: string;
  email: string;
  tier: "owner" | "admin" | "staff";
  grantRole: "owner" | "admin" | "staff";
  scopeType: "org" | "own";
  scopeKey: string;
}

const ACTORS: Record<ActorName, ActorSeed> = {
  owner: {
    name: "E2E Owner",
    email: "owner@e2e.invalid",
    tier: "owner",
    grantRole: "owner",
    scopeType: "org",
    scopeKey: "org",
  },
  admin1: {
    name: "E2E Admin Satu",
    email: "admin1@e2e.invalid",
    tier: "admin",
    grantRole: "admin",
    scopeType: "org",
    scopeKey: "org",
  },
  admin2: {
    name: "E2E Admin Dua",
    email: "admin2@e2e.invalid",
    tier: "admin",
    grantRole: "admin",
    scopeType: "org",
    scopeKey: "org",
  },
  staff1: {
    name: "E2E Staff Satu",
    email: "staff1@e2e.invalid",
    tier: "staff",
    grantRole: "staff",
    scopeType: "own",
    scopeKey: "desk:bangli",
  },
  staff2: {
    name: "E2E Staff Dua",
    email: "staff2@e2e.invalid",
    tier: "staff",
    grantRole: "staff",
    scopeType: "own",
    scopeKey: "desk:bangli",
  },
};

function log(message: string): void {
  process.stdout.write(`[m07-e2e] ${message}\n`);
}

async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

async function waitFor<T>(
  label: string,
  fn: () => Promise<T | null>,
  timeoutMs = 90_000,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

async function hostPort(
  container: string,
  containerPort: number,
): Promise<number> {
  const output = await docker(["port", container, `${containerPort}/tcp`]);
  const match = output.match(/:(\d+)\s*$/m);
  if (!match) throw new Error(`Could not parse docker port output: ${output}`);
  return Number(match[1]);
}

function spawnDetached(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  logFile: string,
): number {
  const fd = openSync(logFile, "a");
  const child = spawn(command, args, {
    cwd: repoRoot,
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd],
    shell: process.platform === "win32" && command === "pnpm",
  });
  child.unref();
  closeSync(fd);
  if (!child.pid) throw new Error(`Failed to spawn ${command}`);
  return child.pid;
}

async function waitForHttp(url: string, timeoutMs = 120_000): Promise<void> {
  await waitFor(
    `HTTP ${url}`,
    async () => {
      const response = await fetch(url, { redirect: "manual" });
      return response.status < 500 ? true : null;
    },
    timeoutMs,
  );
}

async function applyMigrations(container: string): Promise<void> {
  const available = new Set(
    readdirSync(migrationsDir).filter((name) => /^\d{3}-.*\.sql$/.test(name)),
  );
  const missing = REQUIRED_MIGRATIONS.filter((name) => !available.has(name));
  if (missing.length > 0) {
    throw new Error(`Missing required migrations: ${missing.join(", ")}`);
  }
  const files = REQUIRED_MIGRATIONS.slice().sort();
  for (const file of files) {
    const sql = readFileSync(path.join(migrationsDir, file), "utf8");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "docker",
        [
          "exec",
          "-i",
          container,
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
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Migration ${file} failed (${code}): ${stderr}`));
      });
      child.stdin.end(sql);
    });
    log(`applied ${file}`);
  }
}

async function seed(adminUrl: string): Promise<{
  tokens: Record<ActorName, string>;
  userIds: Record<ActorName, string>;
  grantIds: Record<ActorName, string>;
}> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  const tokens = {} as Record<ActorName, string>;
  const userIds = {} as Record<ActorName, string>;
  const grantIds = {} as Record<ActorName, string>;
  try {
    for (const [actor, seed] of Object.entries(ACTORS) as Array<
      [ActorName, ActorSeed]
    >) {
      const user = await client.query<{ id: string }>(
        `INSERT INTO private_core.users
           (name, email, account_tier, status, switch_eligible, two_factor_enabled)
         VALUES ($1, $2, $3, 'active', false, true)
         RETURNING id`,
        [seed.name, seed.email, seed.tier],
      );
      const userId = user.rows[0]!.id;
      const grant = await client.query<{ id: string }>(
        `INSERT INTO private_core.role_grants
           (user_id, role, scope_type, scope_key, granted_by_user_id)
         VALUES ($1, $2, $3, $4, NULL)
         RETURNING id`,
        [userId, seed.grantRole, seed.scopeType, seed.scopeKey],
      );
      const grantId = grant.rows[0]!.id;
      const token = randomBytes(32).toString("hex");
      await client.query(
        `INSERT INTO private_core.sessions
           (user_id, token, expires_at, absolute_expires_at, active_grant_id,
            authz_epoch, mfa_verified_at, last_activity_at)
         VALUES ($1, $2, now() + interval '2 hours',
                 now() + interval '8 hours', $3, 1, now(), now())`,
        [userId, token, grantId],
      );
      tokens[actor] = token;
      userIds[actor] = userId;
      grantIds[actor] = grantId;
    }
    // M07 public publish validates the section against the registry (F5), so
    // the synthetic layout section used by the browser matrix must exist.
    await client.query(
      `INSERT INTO public_read.homepage_sections
         (section_key, title, query_spec, manual_picks, version)
       VALUES ('beranda-utama', 'Beranda Utama', '{}'::jsonb, '[]'::jsonb, 1)
       ON CONFLICT (section_key) DO NOTHING`,
    );
  } finally {
    await client.end();
  }
  return { tokens, userIds, grantIds };
}

export default async function globalSetup(): Promise<void> {
  mkdirSync(runtimeDir, { recursive: true });
  rmSync(runtimeFile, { force: true });
  for (const dir of ["shots", "playwright-artifacts", "playwright-report"]) {
    mkdirSync(path.join(evidenceDir, dir), { recursive: true });
  }

  const suffix = randomBytes(4).toString("hex");
  const pgName = `ibb-e2e-pg-${suffix}`;
  const s3Name = `ibb-e2e-s3-${suffix}`;
  const passwords = {
    admin: randomBytes(24).toString("hex"),
    cms: randomBytes(24).toString("hex"),
    worker: randomBytes(24).toString("hex"),
    migrator: randomBytes(24).toString("hex"),
    publisher: randomBytes(24).toString("hex"),
    notification: randomBytes(24).toString("hex"),
    analytics: randomBytes(24).toString("hex"),
    audit: randomBytes(24).toString("hex"),
    integrity: randomBytes(24).toString("hex"),
    portal: randomBytes(24).toString("hex"),
  };
  const authSecret = randomBytes(48).toString("hex");
  const s3Access = `e2e-${suffix}`;
  const s3Secret = randomBytes(24).toString("hex");
  const spawnedPids: number[] = [];

  try {
    if (!existsSync(path.join(migrationsDir, "019-m07-serve-integrity.sql"))) {
      throw new Error("M07 migrations are not present in the working tree.");
    }
    log("starting disposable PostgreSQL");
    await docker([
      "run",
      "-d",
      "--rm",
      "--name",
      pgName,
      "-e",
      `POSTGRES_USER=m00_admin`,
      "-e",
      `POSTGRES_DB=infobanglibali`,
      "-e",
      `POSTGRES_PASSWORD=${passwords.admin}`,
      "-e",
      `PORTAL_READER_PASSWORD=${passwords.portal}`,
      "-e",
      `CMS_RUNTIME_PASSWORD=${passwords.cms}`,
      "-e",
      `WORKER_PUBLISHER_PASSWORD=${passwords.publisher}`,
      "-e",
      `WORKER_MEDIA_PASSWORD=${passwords.worker}`,
      "-e",
      `WORKER_NOTIFICATION_PASSWORD=${passwords.notification}`,
      "-e",
      `ANALYTICS_INGEST_PASSWORD=${passwords.analytics}`,
      "-e",
      `AUDIT_WRITER_PASSWORD=${passwords.audit}`,
      "-e",
      `INTEGRITY_READER_PASSWORD=${passwords.integrity}`,
      "-e",
      `DB_MIGRATOR_PASSWORD=${passwords.migrator}`,
      "-v",
      `${path.join(repoRoot, "infra/postgres/init").replace(/\\/g, "/")}:/docker-entrypoint-initdb.d:ro`,
      "-p",
      "127.0.0.1::5432",
      POSTGRES_IMAGE,
    ]);
    const pgPort = await waitFor("PostgreSQL host port", async () => {
      try {
        return await hostPort(pgName, 5432);
      } catch {
        return null;
      }
    });
    const adminUrl = `postgresql://m00_admin:${passwords.admin}@127.0.0.1:${pgPort}/infobanglibali`;
    await waitFor("PostgreSQL readiness", async () => {
      const client = new Client({ connectionString: adminUrl });
      try {
        await client.connect();
        await client.query("SELECT 1");
        return true;
      } catch {
        return null;
      } finally {
        await client.end().catch(() => undefined);
      }
    });
    await applyMigrations(pgName);

    log("starting disposable S3Mock");
    await docker([
      "run",
      "-d",
      "--rm",
      "--name",
      s3Name,
      "-p",
      "127.0.0.1::9090",
      S3MOCK_IMAGE,
    ]);
    const s3Port = await waitFor("S3Mock host port", async () => {
      try {
        return await hostPort(s3Name, 9090);
      } catch {
        return null;
      }
    });
    const storageEndpoint = `http://127.0.0.1:${s3Port}`;
    await waitForHttp(`${storageEndpoint}/favicon.ico`);
    for (const bucket of Object.values(buckets)) {
      const created = await fetch(`${storageEndpoint}/${bucket}`, {
        method: "PUT",
      });
      if (created.status !== 200 && created.status !== 409) {
        throw new Error(
          `Could not create S3Mock bucket ${bucket}: ${created.status}`,
        );
      }
    }

    const seeded = await seed(adminUrl);

    log("starting synthetic scanner");
    spawnedPids.push(
      spawnDetached(
        process.execPath,
        [path.join(repoRoot, "tests/m07-e2e/harness/synthetic-scanner.mjs")],
        { ...process.env, SCANNER_PORT: String(SCANNER_PORT) },
        path.join(runtimeDir, "m07-scanner.log"),
      ),
    );
    await waitForHttp(`http://127.0.0.1:${SCANNER_PORT}/health`);

    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      NEXT_TELEMETRY_DISABLED: "1",
      MEDIA_STORAGE_ENDPOINT: storageEndpoint,
      S3MOCK_ENDPOINT: storageEndpoint,
      MEDIA_STORAGE_ACCESS_KEY_ID: s3Access,
      MEDIA_STORAGE_SECRET_ACCESS_KEY: s3Secret,
      MEDIA_STORAGE_REGION: "auto",
      MEDIA_QUARANTINE_BUCKET: buckets.quarantine,
      MEDIA_ORIGINALS_BUCKET: buckets.originals,
      MEDIA_VARIANTS_BUCKET: buckets.variants,
    };

    log("starting CMS dev server");
    spawnedPids.push(
      spawnDetached(
        "pnpm",
        ["--filter", "@ibb/cms", "dev"],
        {
          ...sharedEnv,
          PORT: String(CMS_PORT),
          CMS_BASE_URL: `http://127.0.0.1:${CMS_PORT}`,
          CMS_TRUSTED_ORIGINS: `http://127.0.0.1:${CMS_PORT}`,
          CMS_AUTH_SECRET: authSecret,
          CMS_RUNTIME_DATABASE_URL: `postgresql://cms_runtime:${passwords.cms}@127.0.0.1:${pgPort}/infobanglibali`,
          PORTAL_READER_DATABASE_URL: `postgresql://portal_reader:${passwords.portal}@127.0.0.1:${pgPort}/infobanglibali`,
        },
        path.join(runtimeDir, "m07-cms.log"),
      ),
    );
    await waitForHttp(`http://127.0.0.1:${CMS_PORT}/masuk`, 180_000);

    log("starting portal dev server");
    spawnedPids.push(
      spawnDetached(
        "pnpm",
        ["--filter", "@ibb/portal", "dev"],
        {
          ...sharedEnv,
          PORT: String(PORTAL_PORT),
          CMS_PUBLIC_BASE_URL: `http://127.0.0.1:${CMS_PORT}`,
        },
        path.join(runtimeDir, "m07-portal.log"),
      ),
    );
    await waitForHttp(`http://127.0.0.1:${PORTAL_PORT}/`, 180_000);

    log("starting media worker");
    spawnedPids.push(
      spawnDetached(
        "pnpm",
        ["--filter", "@ibb/worker", "start"],
        {
          ...sharedEnv,
          PORT: String(WORKER_PORT),
          WORKER_MEDIA_DATABASE_URL: `postgresql://worker_media:${passwords.worker}@127.0.0.1:${pgPort}/infobanglibali`,
          MEDIA_SCANNER_URL: `http://127.0.0.1:${SCANNER_PORT}/scan`,
          MEDIA_WORKER_INTERVAL_MS: "1000",
          MEDIA_WORKER_IDENTITY: `worker_media:e2e-${suffix}`,
        },
        path.join(runtimeDir, "m07-worker.log"),
      ),
    );
    await waitForHttp(`http://127.0.0.1:${WORKER_PORT}/`);

    writeFileSync(
      runtimeFile,
      JSON.stringify(
        {
          suffix,
          containers: { postgres: pgName, s3mock: s3Name },
          pids: spawnedPids,
          http: {
            cms: `http://127.0.0.1:${CMS_PORT}`,
            portal: `http://127.0.0.1:${PORTAL_PORT}`,
            worker: `http://127.0.0.1:${WORKER_PORT}`,
            scanner: `http://127.0.0.1:${SCANNER_PORT}`,
          },
          storage: { endpoint: storageEndpoint, buckets },
          db: {
            adminUrl,
            host: "127.0.0.1",
            port: pgPort,
            cmsUrl: `postgresql://cms_runtime:${passwords.cms}@127.0.0.1:${pgPort}/infobanglibali`,
            migratorUrl: `postgresql://db_migrator:${passwords.migrator}@127.0.0.1:${pgPort}/infobanglibali`,
          },
          auth: {
            secret: authSecret,
            cookieName: "better-auth.session_token",
            tokens: seeded.tokens,
          },
          actors: seeded.userIds,
          grants: seeded.grantIds,
        },
        null,
        2,
      ),
      "utf8",
    );
    log("ready");
  } catch (error) {
    for (const pid of spawnedPids) {
      try {
        if (process.platform === "win32") {
          await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true,
          });
        } else {
          process.kill(pid);
        }
      } catch {
        // best effort
      }
    }
    await docker(["rm", "-f", pgName, s3Name]).catch(() => undefined);
    throw error;
  }
}
