import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyM01AuthMigration,
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  assertWorkerDatabaseRole,
  DEFAULT_MEDIA_LIMITS,
  runMediaJobs,
  sha256Hex,
  type MediaObjectStore,
  type MediaProcessingLimits,
  type MediaScanVerdict,
  type MediaScanner,
  type MediaTranscoder,
} from "../packages/auth/src/media-worker.js";
import {
  createSharpMediaTranscoder,
  detectMediaFormat,
  processMediaBytes,
} from "../apps/worker/src/media-worker.js";

const JPEG = Buffer.from(
  "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAADAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCEAHqc/9k=",
  "base64",
);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAEElEQVQImWPYrGENRww4OQAD8g0JIpCV9gAAAABJRU5ErkJggg==",
  "base64",
);
const WEBP = Buffer.from(
  "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoEAAMAAUAmJaACdLoAA5gA/vD6K67xaUa/+ysf+lY/9Kx+5QAAAA==",
  "base64",
);

/** Minimal EXIF/TIFF APP1 with GPS latitude/longitude for GPS-strip proof. */
function gpsJpeg(): Buffer {
  const tiff = Buffer.alloc(8 + 18 + 66 + 48 + 16);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  let p = 8;
  tiff.writeUInt16LE(1, p);
  p += 2;
  tiff.writeUInt16LE(0x8825, p);
  p += 2;
  tiff.writeUInt16LE(4, p);
  p += 2;
  tiff.writeUInt32LE(1, p);
  p += 4;
  tiff.writeUInt32LE(26, p);
  p += 4;
  tiff.writeUInt32LE(0, p);

  const dataOffset = 92;
  let g = 26;
  tiff.writeUInt16LE(5, g);
  g += 2;
  const entries: Array<[number, number, number, number | string]> = [
    [0x0001, 2, 2, "S\0"],
    [0x0002, 5, 3, dataOffset],
    [0x0003, 2, 2, "E\0"],
    [0x0004, 5, 3, dataOffset + 24],
    [0x0005, 1, 1, 0],
  ];
  for (const [tag, type, count, value] of entries) {
    tiff.writeUInt16LE(tag, g);
    tiff.writeUInt16LE(type, g + 2);
    tiff.writeUInt32LE(count, g + 4);
    if (typeof value === "string") tiff.write(value, g + 8, "ascii");
    else if (tag === 0x0005) tiff.writeUInt8(value, g + 8);
    else tiff.writeUInt32LE(value, g + 8);
    g += 12;
  }
  tiff.writeUInt32LE(0, g);
  const rationals = [
    [8, 1],
    [31, 1],
    [12, 1],
    [115, 1],
    [13, 1],
    [44, 1],
  ];
  let d = dataOffset;
  for (const [n, den] of rationals) {
    tiff.writeUInt32LE(n, d);
    tiff.writeUInt32LE(den, d + 4);
    d += 8;
  }

  const payload = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const header = Buffer.alloc(4);
  header.writeUInt16BE(0xffe1, 0);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([
    JPEG.subarray(0, 2),
    header,
    payload,
    JPEG.subarray(2),
  ]);
}

const limits: MediaProcessingLimits = { ...DEFAULT_MEDIA_LIMITS };

describe("MED-02 Sharp transcode pipeline", () => {
  it("accepts jpeg/png/webp and hashes processed bytes", async () => {
    for (const [bytes, mime, format] of [
      [JPEG, "image/jpeg", "jpeg"],
      [PNG, "image/png", "png"],
      [WEBP, "image/webp", "webp"],
    ] as const) {
      const result = await processMediaBytes(bytes, {
        declaredMime: mime,
        limits,
      });
      expect(result.ok, format).toBe(true);
      if (!result.ok) throw new Error(result.code);
      expect(result.format).toBe(format);
      expect(result.checksum).toBe(sha256Hex(result.bytes));
      expect(result.width).toBe(4);
    }
  });

  it("rejects SVG, executables, malformed bytes and format confusion", async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expect(
      (await processMediaBytes(svg, { declaredMime: "image/svg+xml", limits }))
        .ok,
    ).toBe(false);
    expect(
      await processMediaBytes(svg, { declaredMime: "image/svg+xml", limits }),
    ).toMatchObject({ code: "SVG_NOT_ALLOWED" });

    const exe = Buffer.from("MZ\x90\x00\x03\x00\x00\x00", "binary");
    expect(
      await processMediaBytes(exe, { declaredMime: "image/jpeg", limits }),
    ).toMatchObject({ code: "DISGUISED_EXECUTABLE" });

    expect(
      await processMediaBytes(Buffer.from("not an image"), {
        declaredMime: "image/jpeg",
        limits,
      }),
    ).toMatchObject({ code: "FORMAT_NOT_ALLOWED" });

    expect(
      await processMediaBytes(JPEG, { declaredMime: "image/png", limits }),
    ).toMatchObject({ code: "FORMAT_MISMATCH" });

    expect(
      await processMediaBytes(PNG.subarray(0, 40), {
        declaredMime: "image/png",
        limits,
      }),
    ).toMatchObject({ code: "MALFORMED_MEDIA" });
  });

  it("strips trailing polyglot payload and GPS/EXIF metadata on re-encode", async () => {
    const polyglot = Buffer.concat([
      JPEG,
      Buffer.from("<?php system($_GET['c']); ?>"),
    ]);
    const poly = await processMediaBytes(polyglot, {
      declaredMime: "image/jpeg",
      limits,
    });
    expect(poly.ok).toBe(true);
    if (!poly.ok) throw new Error(poly.code);
    expect(poly.bytes.includes(Buffer.from("<?php"))).toBe(false);

    const withGps = gpsJpeg();
    expect(withGps.includes(Buffer.from("Exif\0\0", "binary"))).toBe(true);
    const processed = await processMediaBytes(withGps, {
      declaredMime: "image/jpeg",
      limits,
    });
    expect(processed.ok).toBe(true);
    if (!processed.ok) throw new Error(processed.code);
    expect(processed.bytes.includes(Buffer.from("Exif\0\0", "binary"))).toBe(
      false,
    );
    expect(processed.bytes.length).toBeLessThan(withGps.length);
  });

  it("bounds input bytes, dimensions and pixels", async () => {
    expect(
      await processMediaBytes(Buffer.alloc(0), {
        declaredMime: "image/jpeg",
        limits,
      }),
    ).toMatchObject({ code: "EMPTY_INPUT" });
    expect(
      await processMediaBytes(JPEG, {
        declaredMime: "image/jpeg",
        limits: { ...limits, maxInputBytes: 10 },
      }),
    ).toMatchObject({ code: "INPUT_BYTE_LIMIT" });
    expect(
      await processMediaBytes(JPEG, {
        declaredMime: "image/jpeg",
        limits: { ...limits, maxDimension: 2 },
      }),
    ).toMatchObject({ code: "DIMENSION_LIMIT" });
    expect(
      await processMediaBytes(JPEG, {
        declaredMime: "image/jpeg",
        limits: { ...limits, maxPixels: 1 },
      }),
    ).toMatchObject({ code: "PIXEL_LIMIT" });
  });

  it("detects format from magic bytes, not the declared extension", () => {
    expect(detectMediaFormat(JPEG)).toMatchObject({ format: "jpeg" });
    expect(detectMediaFormat(PNG)).toMatchObject({ format: "png" });
    expect(detectMediaFormat(WEBP)).toMatchObject({ format: "webp" });
    expect(detectMediaFormat(Buffer.from("GIF89a"))).toMatchObject({
      format: null,
      detected: "gif",
    });
  });
});

class FakeStore implements MediaObjectStore {
  readonly sources = new Map<string, Buffer>();
  readonly variants = new Map<string, Buffer>();
  readonly written: Array<{ checksum: string; format: string }> = [];
  readonly deleted: string[] = [];
  sourceOverride: Buffer | null = null;
  onWrite: (() => Promise<void>) | null = null;

  async readSource(input: {
    assetId: string;
    quarantineKey: string;
  }): Promise<Buffer> {
    const bytes = this.sourceOverride ?? this.sources.get(input.quarantineKey);
    if (!bytes) throw new Error("SOURCE_MISSING");
    return bytes;
  }

  async writeVariant(input: {
    assetId: string;
    version: number;
    checksum: string;
    format: "jpeg" | "png" | "webp";
    bytes: Buffer;
  }): Promise<{ storageKey: string }> {
    await this.onWrite?.();
    const storageKey = `variants/${randomBytes(16).toString("hex")}`;
    this.variants.set(storageKey, input.bytes);
    this.written.push({ checksum: input.checksum, format: input.format });
    return { storageKey };
  }

  async deleteVariant(storageKey: string): Promise<void> {
    this.deleted.push(storageKey);
    this.variants.delete(storageKey);
  }
}

class FakeScanner implements MediaScanner {
  mode: "clean" | "infected" | "unavailable" | "test" | "throw" = "clean";
  onScan: (() => Promise<void>) | null = null;
  calls = 0;

  async scan(): Promise<MediaScanVerdict> {
    this.calls += 1;
    await this.onScan?.();
    switch (this.mode) {
      case "infected":
        return { status: "infected", signature: "EICAR-Test" };
      case "unavailable":
        return { status: "unavailable", reason: "down" };
      case "test":
        return { status: "test" };
      case "throw":
        throw new Error("scanner offline");
      default:
        return { status: "clean" };
    }
  }
}

const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
const workerUrl = process.env.WORKER_MEDIA_DATABASE_URL;
const dbReady = Boolean(migratorUrl && workerUrl);

describe.skipIf(!dbReady)("MED-02 media worker lifecycle (real PG)", () => {
  let migrator: Pool;
  let workerPool: Pool;
  let db: CmsDatabase;
  let ownerId: string;
  let seededAssetId = "";

  async function withRole<T>(
    role: "core_owner" | "audit_owner",
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await migrator.connect();
    try {
      await client.query(`SET ROLE ${role}`);
      return await run(client);
    } finally {
      await client.query("RESET ROLE").catch(() => undefined);
      client.release();
    }
  }

  const exec = async <T = Record<string, unknown>>(
    sqlText: string,
    values: unknown[] = [],
  ): Promise<T[]> =>
    withRole("core_owner", async (client) => {
      const result = await client.query(sqlText, values);
      return result.rows as T[];
    });

  const execAudit = async <T = Record<string, unknown>>(
    sqlText: string,
    values: unknown[] = [],
  ): Promise<T[]> =>
    withRole("audit_owner", async (client) => {
      const result = await client.query(sqlText, values);
      return result.rows as T[];
    });

  beforeAll(async () => {
    migrator = new Pool({ connectionString: migratorUrl, max: 2 });
    // Base roles/users must exist before the raw 011 apply below.
    await applyM01AuthMigration(migrator);
    const migration = readFileSync(
      path.resolve(
        process.cwd(),
        "infra/postgres/migrations/011-m05-media.sql",
      ),
      "utf8",
    );
    await withRole("core_owner", async (client) => {
      await client.query("SELECT pg_advisory_lock(72819411)");
      try {
        await client.query(migration);
      } finally {
        await client
          .query("SELECT pg_advisory_unlock(72819411)")
          .catch(() => undefined);
      }
    });
    const pool = createServerDatabasePool(workerUrl!);
    workerPool = pool.pool;
    db = pool.db;

    await withRole("core_owner", async (client) => {
      await client.query(
        `TRUNCATE TABLE private_core.media_variants,
                        private_core.media_processing_jobs,
                        private_core.revision_media,
                        private_core.media_upload_intents,
                        private_core.media_assets
           CASCADE`,
      );
    });

    const users = await exec<{ id: string }>(
      `INSERT INTO private_core.users (name, email, account_tier, status)
       VALUES ('Media Worker Fixture', 'm05-worker-fixture@example.test',
               'staff', 'active')
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
    );
    ownerId = users[0]!.id;
  });

  afterAll(async () => {
    await workerPool?.end();
    await migrator?.end();
  });

  async function seedAsset(input: {
    bytes: Buffer;
    state?: string;
    mime?: string;
    checksum?: string;
    jobState?: string;
    leaseOwner?: string | null;
    leaseExpiresAt?: Date | null;
    attemptCount?: number;
  }): Promise<{ assetId: string; jobId: string; quarantineKey: string }> {
    const quarantineKey = `media/${randomBytes(24).toString("hex")}`;
    const checksum = input.checksum ?? sha256Hex(input.bytes);
    const rows = await exec<{ id: string }>(
      `INSERT INTO private_core.media_assets
         (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
          mime_guessed, quarantine_key)
       VALUES ($1, 'desk:bangli', 'image', $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        ownerId,
        input.state ?? "pending",
        checksum,
        input.bytes.length,
        input.mime ?? "image/jpeg",
        quarantineKey,
      ],
    );
    const assetId = rows[0]!.id;
    const jobs = await exec<{ id: string }>(
      `INSERT INTO private_core.media_processing_jobs
         (asset_id, state, lease_owner, lease_expires_at, attempt_count,
          idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        assetId,
        input.jobState ?? "queued",
        input.leaseOwner ?? null,
        input.leaseExpiresAt ?? null,
        input.attemptCount ?? 0,
        `media-processing:${randomBytes(12).toString("hex")}`,
      ],
    );
    return { assetId, jobId: jobs[0]!.id, quarantineKey };
  }

  async function assetRow(assetId: string): Promise<{
    state: string;
    checksum: string;
    width: number | null;
    height: number | null;
  }> {
    const rows = await exec<{
      state: string;
      checksum: string;
      width: number | null;
      height: number | null;
    }>(
      `SELECT state, checksum, width, height
         FROM private_core.media_assets WHERE id = $1`,
      [assetId],
    );
    return rows[0]!;
  }

  async function jobRow(jobId: string): Promise<{
    state: string;
    last_error: string | null;
    attempt_count: number;
    lease_owner: string | null;
  }> {
    const rows = await exec<{
      state: string;
      last_error: string | null;
      attempt_count: number;
      lease_owner: string | null;
    }>(
      `SELECT state, last_error, attempt_count, lease_owner
         FROM private_core.media_processing_jobs WHERE id = $1`,
      [jobId],
    );
    return rows[0]!;
  }

  function workerRun(
    store: MediaObjectStore,
    scanner: MediaScanner,
    overrides: Partial<{
      maxAttempts: number;
      maxJobs: number;
      transcoder: MediaTranscoder;
      now: Date;
    }> = {},
  ) {
    return runMediaJobs(db, {
      store,
      scanner,
      transcoder: overrides.transcoder ?? createSharpMediaTranscoder(),
      workerIdentity: "worker_media:m05-test",
      maxAttempts: overrides.maxAttempts ?? 3,
      ...(overrides.maxJobs !== undefined
        ? { maxJobs: overrides.maxJobs }
        : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
    });
  }

  it("processes quarantined bytes to a ready immutable variant with audit evidence", async () => {
    const store = new FakeStore();
    const scanner = new FakeScanner();
    const seeded = await seedAsset({ bytes: JPEG });
    store.sources.set(seeded.quarantineKey, JPEG);

    const summary = await workerRun(store, scanner);
    expect(summary.claimed).toBe(1);
    expect(summary.succeeded).toEqual([seeded.jobId]);

    const asset = await assetRow(seeded.assetId);
    expect(asset.state).toBe("ready");
    expect(asset.width).toBe(4);
    expect(asset.height).toBe(3);

    const variants = await exec<{
      asset_version: number;
      variant: string;
      format: string;
      checksum: string;
      byte_size: string;
      state: string;
      storage_key: string;
    }>(
      `SELECT asset_version, variant, format, checksum, byte_size, state,
              storage_key
         FROM private_core.media_variants WHERE asset_id = $1`,
      [seeded.assetId],
    );
    expect(variants).toHaveLength(1);
    expect(variants[0]).toMatchObject({
      asset_version: 1,
      variant: "processed",
      state: "ready",
    });
    expect(variants[0]!.checksum).toBe(store.written[0]!.checksum);
    expect(Number(variants[0]!.byte_size)).toBeGreaterThan(0);
    expect(store.variants.has(variants[0]!.storage_key)).toBe(true);
    // "Checksums from processed bytes": the ready asset records the processed
    // derivative checksum/size, matching the immutable variant.
    expect(asset.checksum).toBe(variants[0]!.checksum);

    expect(await jobRow(seeded.jobId)).toMatchObject({
      state: "ready",
      last_error: null,
      attempt_count: 1,
      lease_owner: null,
    });

    const audit = await execAudit<{
      action: string;
      actor_active_role: string;
    }>(
      `SELECT action, actor_active_role FROM audit.audit_events
        WHERE target_id = $1 AND action LIKE 'media.job.%'`,
      [seeded.jobId],
    );
    expect(audit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["media.job.claimed", "media.job.succeeded"]),
    );
    expect(audit.every((row) => row.actor_active_role === "worker_media")).toBe(
      true,
    );
  });

  it("replays idempotently without rewriting the variant", async () => {
    const store = new FakeStore();
    const seeded = await seedAsset({ bytes: PNG, mime: "image/png" });
    store.sources.set(seeded.quarantineKey, PNG);
    await workerRun(store, new FakeScanner());

    const writes = store.written.length;
    const replayJob = await exec<{ id: string }>(
      `INSERT INTO private_core.media_processing_jobs
         (asset_id, state, idempotency_key)
       VALUES ($1, 'queued', $2) RETURNING id`,
      [seeded.assetId, `media-processing:${randomBytes(12).toString("hex")}`],
    );
    const summary = await workerRun(store, new FakeScanner());
    expect(summary.succeeded).toEqual([replayJob[0]!.id]);
    expect(store.written.length).toBe(writes);
    expect(await jobRow(replayJob[0]!.id)).toMatchObject({
      state: "ready",
    });
    const count = await exec<{ count: string }>(
      `SELECT count(*)::text AS count FROM private_core.media_variants
        WHERE asset_id = $1`,
      [seeded.assetId],
    );
    expect(count[0]!.count).toBe("1");
  });

  it("rejects malware and test-scanner verdicts, never marking ready", async () => {
    for (const mode of ["infected", "test"] as const) {
      const store = new FakeStore();
      const scanner = new FakeScanner();
      scanner.mode = mode;
      const seeded = await seedAsset({ bytes: JPEG });
      store.sources.set(seeded.quarantineKey, JPEG);

      const summary = await workerRun(store, scanner);
      expect(summary.rejected).toHaveLength(1);
      expect((await assetRow(seeded.assetId)).state).toBe("rejected");
      expect(await jobRow(seeded.jobId)).toMatchObject({
        state: "failed",
        last_error:
          mode === "infected" ? "MALWARE_DETECTED" : "TEST_SCANNER_REJECTED",
      });
      const variants = await exec<{ count: string }>(
        `SELECT count(*)::text AS count FROM private_core.media_variants
          WHERE asset_id = $1`,
        [seeded.assetId],
      );
      expect(variants[0]!.count).toBe("0");
    }
  });

  it("retries scanner-down with bounded attempts and fails closed", async () => {
    const store = new FakeStore();
    const scanner = new FakeScanner();
    scanner.mode = "unavailable";
    const seeded = await seedAsset({ bytes: JPEG });
    store.sources.set(seeded.quarantineKey, JPEG);

    const first = await workerRun(store, scanner, { maxAttempts: 2 });
    expect(first.retried).toHaveLength(1);
    expect((await assetRow(seeded.assetId)).state).toBe("quarantined");
    expect(await jobRow(seeded.jobId)).toMatchObject({
      state: "queued",
      last_error: "SCANNER_UNAVAILABLE",
      attempt_count: 1,
    });

    const second = await workerRun(store, scanner, { maxAttempts: 2 });
    expect(second.failed).toHaveLength(1);
    expect((await assetRow(seeded.assetId)).state).toBe("failed");
    expect(await jobRow(seeded.jobId)).toMatchObject({
      state: "failed",
      last_error: "SCANNER_UNAVAILABLE",
      attempt_count: 2,
    });

    const third = await workerRun(store, scanner, { maxAttempts: 2 });
    expect(third.claimed).toBe(0);
  });

  it("rejects source substitution and non-retryable malformed input", async () => {
    const store = new FakeStore();
    const seeded = await seedAsset({ bytes: JPEG });
    store.sourceOverride = PNG;

    const summary = await workerRun(store, new FakeScanner());
    expect(summary.rejected[0]).toMatchObject({
      id: seeded.jobId,
      code: "SOURCE_CHECKSUM_MISMATCH",
    });
    expect((await assetRow(seeded.assetId)).state).toBe("rejected");
    expect(store.written).toHaveLength(0);
  });

  it("reclaims expired processing leases but not fresh ones", async () => {
    const store = new FakeStore();
    const scanner = new FakeScanner();
    const expired = await seedAsset({
      bytes: JPEG,
      jobState: "processing",
      leaseOwner: "worker_media:dead",
      leaseExpiresAt: new Date(Date.now() - 60_000),
    });
    const fresh = await seedAsset({
      bytes: JPEG,
      jobState: "processing",
      leaseOwner: "worker_media:alive",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    store.sources.set(expired.quarantineKey, JPEG);
    store.sources.set(fresh.quarantineKey, JPEG);

    const summary = await workerRun(store, scanner);
    expect(summary.claimed).toBe(1);
    expect(summary.succeeded).toEqual([expired.jobId]);
    expect((await jobRow(fresh.jobId)).state).toBe("processing");
    expect((await jobRow(fresh.jobId)).lease_owner).toBe("worker_media:alive");
  });

  it("observes scanning then processing states before commit", async () => {
    const store = new FakeStore();
    const scanner = new FakeScanner();
    const seen: string[] = [];
    scanner.onScan = async () => {
      const rows = await exec<{ state: string }>(
        `SELECT state FROM private_core.media_assets WHERE id = $1`,
        [seededAssetId],
      );
      seen.push(rows[0]!.state);
    };
    const real = createSharpMediaTranscoder();
    const transcoder: MediaTranscoder = {
      async transcode(input) {
        const rows = await exec<{ state: string }>(
          `SELECT state FROM private_core.media_assets WHERE id = $1`,
          [seededAssetId],
        );
        seen.push(rows[0]!.state);
        return real.transcode(input);
      },
    };
    const seeded = await seedAsset({ bytes: WEBP, mime: "image/webp" });
    seededAssetId = seeded.assetId;
    store.sources.set(seeded.quarantineKey, WEBP);

    await workerRun(store, scanner, { transcoder });
    expect(seen).toEqual(["scanning", "processing"]);
  });

  it("cleans up a written variant when the lease is lost before commit", async () => {
    const store = new FakeStore();
    const scanner = new FakeScanner();
    const seeded = await seedAsset({ bytes: JPEG });
    store.sources.set(seeded.quarantineKey, JPEG);
    store.onWrite = async () => {
      await exec(
        `UPDATE private_core.media_processing_jobs
            SET lease_owner = 'worker_media:thief',
                lease_expires_at = now() + interval '60 seconds'
          WHERE id = $1`,
        [seeded.jobId],
      );
    };

    const summary = await workerRun(store, scanner);
    expect(summary.skipped).toContain(seeded.jobId);
    expect(store.deleted).toHaveLength(1);
    const variants = await exec<{ count: string }>(
      `SELECT count(*)::text AS count FROM private_core.media_variants
        WHERE asset_id = $1`,
      [seeded.assetId],
    );
    expect(variants[0]!.count).toBe("0");
    expect((await assetRow(seeded.assetId)).state).toBe("processing");
  });

  it("cancels jobs for archived assets without processing", async () => {
    const store = new FakeStore();
    const seeded = await seedAsset({ bytes: JPEG });
    store.sources.set(seeded.quarantineKey, JPEG);
    await exec(
      `UPDATE private_core.media_assets SET state = 'archived' WHERE id = $1`,
      [seeded.assetId],
    );
    const summary = await workerRun(store, new FakeScanner());
    expect(summary.skipped).toContain(seeded.jobId);
    expect(await jobRow(seeded.jobId)).toMatchObject({
      state: "cancelled",
      last_error: "ASSET_ARCHIVED",
    });
    expect(store.written).toHaveLength(0);
  });

  it("fails closed unless the connection is the worker_media identity", async () => {
    await expect(assertWorkerDatabaseRole(db)).resolves.toBeUndefined();
    const nonWorkerPool = createServerDatabasePool(migratorUrl!);
    try {
      await expect(assertWorkerDatabaseRole(nonWorkerPool.db)).rejects.toThrow(
        "worker_media",
      );
    } finally {
      await nonWorkerPool.pool.end();
    }
  });
});
