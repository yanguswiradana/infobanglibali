import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createServerDatabasePool,
  type CmsDatabase,
} from "../packages/db/src/server.js";
import {
  createTaxonomyService,
  recordGateBlockedIncident,
} from "../packages/auth/src/server.js";
import {
  runMediaJobs,
  type MediaScanner,
  type MediaTranscoder,
  type MediaObjectStore,
} from "../packages/auth/src/media-worker.js";
import { setupM05M06, unique, type SeededActor } from "./m05m06-e-support.js";

/**
 * Lane G — SEC-06/07 concurrency probes.
 * Barriers and pre-attached rejection handlers; no sleeps.
 */

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const settle = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

let harness: Awaited<ReturnType<typeof setupM05M06>>;
let admin1: SeededActor;
let admin2: SeededActor;
let staff: SeededActor;

describe("M05/M06 Lane G concurrency and approval binding", () => {
  beforeAll(async () => {
    harness = await setupM05M06();
    await harness.resetTables();
    admin1 = await harness.seedActor({
      name: "Lane G Merge Proposer",
      email: "lane-g-merge1@infobanglibali.test",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    admin2 = await harness.seedActor({
      name: "Lane G Merge Approver",
      email: "lane-g-merge2@infobanglibali.test",
      accountTier: "admin",
      role: "admin",
      scopeType: "org",
      scopeKey: "org",
    });
    staff = await harness.seedActor({
      name: "Lane G Worker Fixture",
      email: "lane-g-worker@infobanglibali.test",
      accountTier: "staff",
      role: "staff",
      scopeType: "own",
      scopeKey: "desk:bangli",
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([
      harness?.cmsPool.end(),
      harness?.workerPool.end(),
      harness?.migratorPool.end(),
    ]);
  });

  it("SEC-06 proposer cannot approve their own merge; distinct admin can", async () => {
    const taxonomy = createTaxonomyService({ db: harness.db });
    const source = await taxonomy.createTag(admin1, {
      name: `Merge Sumber ${randomUUID().slice(0, 6)}`,
      slug: unique("merge-sumber"),
    });
    const target = await taxonomy.createTag(admin1, {
      name: `Merge Target ${randomUUID().slice(0, 6)}`,
      slug: unique("merge-target"),
    });
    const proposal = await taxonomy.proposeMerge(admin1, {
      kind: "tag",
      sourceId: source.id,
      targetId: target.id,
    });

    await expect(
      taxonomy.mergeTerms(admin1, { proposalHash: proposal.proposalHash }),
    ).rejects.toMatchObject({
      status: 403,
      code: "SELF_APPROVAL_DENIED",
    });

    const merged = await taxonomy.mergeTerms(admin2, {
      proposalHash: proposal.proposalHash,
    });
    expect(merged.target.id).toBe(target.id);
    expect(merged.source.state).toBe("archived");
    expect(merged.redirect.targetId).toBe(target.id);

    const audit = await (async () => {
      const client = await harness.migratorPool.connect();
      try {
        await client.query("SET ROLE audit_owner");
        return await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit.audit_events
            WHERE action = 'taxonomy.merge.apply'`,
        );
      } finally {
        await client.query("RESET ROLE").catch(() => undefined);
        client.release();
      }
    })();
    expect(audit.rows[0]!.n).toBe(1);
  }, 60_000);

  it("SEC-06 stale merge proposal fails after the source term changes", async () => {
    const taxonomy = createTaxonomyService({ db: harness.db });
    const source = await taxonomy.createTag(admin1, {
      name: `Stale Sumber ${randomUUID().slice(0, 6)}`,
      slug: unique("stale-sumber"),
    });
    const target = await taxonomy.createTag(admin1, {
      name: `Stale Target ${randomUUID().slice(0, 6)}`,
      slug: unique("stale-target"),
    });
    const proposal = await taxonomy.proposeMerge(admin1, {
      kind: "tag",
      sourceId: source.id,
      targetId: target.id,
    });
    await taxonomy.updateTerm(admin1, "tag", source.id, {
      expectedVersion: source.version,
      name: `Stale Sumber Berubah ${randomUUID().slice(0, 4)}`,
    });
    await expect(
      taxonomy.mergeTerms(admin2, { proposalHash: proposal.proposalHash }),
    ).rejects.toMatchObject({
      status: 409,
      code: "MERGE_PROPOSAL_STALE",
    });
  }, 60_000);

  it("SEC-07 lease double-claim processes a queued job exactly once", async () => {
    const quarantineKey = `media/${randomUUID()}`;
    await harness.storage.putObject({
      capability: "quarantine",
      key: quarantineKey,
      body: PNG,
      contentType: "image/png",
    });
    const seeded = await harness.withCoreOwner(async (client) => {
      const asset = await client.query<{ id: string }>(
        `INSERT INTO private_core.media_assets
           (owner_user_id, desk_scope_key, kind, state, checksum, byte_size,
            mime_guessed, quarantine_key, license, credit, alt_text)
         VALUES ($1, 'desk:bangli', 'image', 'pending', $2, $3, 'image/png',
                 $4, '', '', '')
         RETURNING id`,
        [staff.actor.id, sha(PNG), PNG.length, quarantineKey],
      );
      const assetId = asset.rows[0]!.id;
      const job = await client.query<{ id: string }>(
        `INSERT INTO private_core.media_processing_jobs
           (asset_id, state, idempotency_key)
         VALUES ($1, 'queued', $2)
         RETURNING id`,
        [assetId, unique("job")],
      );
      return { assetId, jobId: job.rows[0]!.id };
    });

    const scanner: MediaScanner = {
      async scan() {
        return { status: "clean" };
      },
    };
    const transcoder: MediaTranscoder = {
      async transcode(input) {
        return {
          ok: true,
          bytes: input.bytes,
          checksum: sha(input.bytes),
          format: "png",
          mime: "image/png",
          width: 1,
          height: 1,
        };
      },
    };
    const store: MediaObjectStore = {
      async readSource({ quarantineKey: key }) {
        const object = await harness.storage.getObject({
          capability: "quarantine",
          key,
          maxBytes: 25 * 1024 * 1024,
        });
        return Buffer.from(object.body);
      },
      async writeVariant({ bytes }) {
        const storageKey = `variant/${randomUUID()}`;
        await harness.storage.putObject({
          capability: "variants",
          key: storageKey,
          body: bytes,
          contentType: "image/png",
        });
        return { storageKey: storageKey.replace(/[^A-Za-z0-9._/-]/g, "") };
      },
      async deleteVariant() {
        // no-op for the synthetic test
      },
    };

    const second = createServerDatabasePool(
      process.env.WORKER_MEDIA_DATABASE_URL!,
    );
    const runs = await Promise.all([
      settle(
        runMediaJobs(harness.workerDb, {
          store,
          scanner,
          transcoder,
          workerIdentity: `worker_media:e2e-a-${randomUUID().slice(0, 6)}`,
          maxJobs: 1,
          limits: { scannerTimeoutMs: 5_000 },
        }),
      ),
      settle(
        runMediaJobs(second.db as CmsDatabase, {
          store,
          scanner,
          transcoder,
          workerIdentity: `worker_media:e2e-b-${randomUUID().slice(0, 6)}`,
          maxJobs: 1,
          limits: { scannerTimeoutMs: 5_000 },
        }),
      ),
    ]);
    await second.pool.end();

    const claimed = runs.reduce(
      (sum, result) => sum + (result.ok ? result.value.claimed : 0),
      0,
    );
    expect(claimed).toBe(1);
    const state = await harness.withCoreOwner((client) =>
      client.query<{ state: string; attempts: number; variants: number }>(
        `SELECT j.state, j.attempt_count AS attempts,
                (SELECT count(*)::int FROM private_core.media_variants v
                  WHERE v.asset_id = j.asset_id) AS variants
           FROM private_core.media_processing_jobs j
          WHERE j.id = $1`,
        [seeded.jobId],
      ),
    );
    expect(state.rows[0]).toMatchObject({
      state: "ready",
      attempts: 1,
      variants: 1,
    });
    const asset = await harness.withCoreOwner((client) =>
      client.query<{ state: string }>(
        "SELECT state FROM private_core.media_assets WHERE id = $1",
        [seeded.assetId],
      ),
    );
    expect(asset.rows[0]!.state).toBe("ready");
  }, 90_000);

  it("SEC-16 v3 gate block emits redacted audit and integrity outbox evidence", async () => {
    const article = await harness.withCoreOwner((client) =>
      client.query<{ id: string }>(
        `INSERT INTO private_core.articles (slug, owner_user_id, desk_scope_key)
         VALUES ($1, $2, 'desk:bangli') RETURNING id`,
        [unique("gate-evidence"), staff.actor.id],
      ),
    );
    const articleId = article.rows[0]!.id;
    const revisionId = randomUUID();
    await recordGateBlockedIncident(
      harness.db,
      {
        userId: admin1.actor.id,
        grantId: admin1.activeGrant.id,
        role: "admin",
        requestId: `req-${randomUUID()}`,
      },
      articleId,
      revisionId,
      { kind: "media", blockers: ["MEDIA_RIGHTS_MISMATCH"] },
      unique("gate-idem"),
    );

    const auditRows = await (async () => {
      const auditClient = await harness.migratorPool.connect();
      try {
        await auditClient.query("SET ROLE audit_owner");
        const audit = await auditClient.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit.audit_events
            WHERE action = 'publication.gate.blocked' AND target_id = $1`,
          [articleId],
        );
        return audit.rows;
      } finally {
        await auditClient.query("RESET ROLE").catch(() => undefined);
        auditClient.release();
      }
    })();
    expect(auditRows[0]?.n).toBe(1);
    const outbox = await harness.withCoreOwner((client) =>
      client.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM private_core.outbox
          WHERE event_type = 'integrity.gate' AND aggregate_id = $1`,
        [articleId],
      ),
    );
    expect(outbox.rows[0]!.payload).toMatchObject({
      code: "MEDIA_BLOCKED",
      kind: "media",
      blockers: ["MEDIA_RIGHTS_MISMATCH"],
    });
  });

  it("SEC-12 category cycle under concurrent moves rejects exactly one side", async () => {
    const taxonomy = createTaxonomyService({ db: harness.db });
    const a = await taxonomy.createCategory(admin1, {
      slug: unique("race-a"),
      name: "Race A",
    });
    const b = await taxonomy.createCategory(admin1, {
      slug: unique("race-b"),
      name: "Race B",
    });
    const results = await Promise.all([
      settle(
        taxonomy.moveTerm(admin1, "category", a.id, {
          expectedVersion: a.version,
          parentId: b.id,
        }),
      ),
      settle(
        taxonomy.moveTerm(admin1, "category", b.id, {
          expectedVersion: b.version,
          parentId: a.id,
        }),
      ),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toHaveLength(1);
  }, 60_000);
});
