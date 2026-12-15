import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool } from "pg";
import {
  applyMigrationsToLatest,
  cmsSchema,
  roleGrants,
  sessions,
  users,
} from "../packages/db/src/server.js";
import {
  acknowledgeAndRestoreMonitorAlert,
  createAdvertisingService,
  createExternalMonitorService,
  createOpsSettingsService,
  getActiveAdSlot,
  getPublicSiteConfig,
  getRedactedIntegrationHealth,
  recordAdAggregateEvent,
  recordConsentPageView,
} from "../packages/auth/src/server.js";

const WORKSPACE_ROOT = process.cwd();

describe("Batch 5 M10, M11, M12 (ADS-01..04, OPS-01..06, INT-01..04)", () => {
  let migratorPool: Pool;
  let cmsPool: Pool;
  let portalPool: Pool;
  let integrityPool: Pool;
  let analyticsPool: Pool;
  let cmsDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let portalDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let integrityDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let analyticsDb: ReturnType<typeof drizzle<typeof cmsSchema>>;

  beforeAll(async () => {
    const migratorUrl = process.env.DB_MIGRATOR_DATABASE_URL;
    const cmsUrl = process.env.CMS_RUNTIME_DATABASE_URL;
    const portalUrl = process.env.PORTAL_READER_DATABASE_URL;
    const integrityUrl = process.env.INTEGRITY_READER_DATABASE_URL;
    const analyticsUrl = process.env.ANALYTICS_INGEST_DATABASE_URL;
    if (
      !migratorUrl ||
      !cmsUrl ||
      !portalUrl ||
      !integrityUrl ||
      !analyticsUrl
    ) {
      throw new Error("Missing required database URLs in test environment");
    }
    migratorPool = new Pool({ connectionString: migratorUrl, max: 2 });
    cmsPool = new Pool({ connectionString: cmsUrl, max: 2 });
    portalPool = new Pool({ connectionString: portalUrl, max: 2 });
    integrityPool = new Pool({ connectionString: integrityUrl, max: 2 });
    analyticsPool = new Pool({ connectionString: analyticsUrl, max: 2 });

    await applyMigrationsToLatest(migratorPool, {
      workspaceRoot: WORKSPACE_ROOT,
    });

    cmsDb = drizzle(cmsPool, { schema: cmsSchema });
    portalDb = drizzle(portalPool, { schema: cmsSchema });
    integrityDb = drizzle(integrityPool, { schema: cmsSchema });
    analyticsDb = drizzle(analyticsPool, { schema: cmsSchema });
  });

  afterAll(async () => {
    await Promise.all([
      migratorPool?.end(),
      cmsPool?.end(),
      portalPool?.end(),
      integrityPool?.end(),
      analyticsPool?.end(),
    ]);
  });

  async function createActor(
    role: "owner" | "admin" | "staff",
    scopeType: "org" | "desk" | "commercial" = role === "owner" ||
    role === "admin"
      ? "org"
      : "commercial",
    scopeKey = scopeType === "org" ? "org" : "ads",
  ) {
    const userId = randomUUID();
    const grantId = randomUUID();
    const sessionId = randomUUID();
    const now = new Date();
    await cmsDb.insert(users).values({
      id: userId,
      email: `${role}-${userId.slice(0, 8)}@example.test`,
      name: `${role} user`,
      status: "active",
      accountTier: role,
    });
    await cmsDb.insert(roleGrants).values({
      id: grantId,
      userId,
      role,
      scopeType,
      scopeKey,
      grantedByUserId: userId,
    });
    await cmsDb.insert(sessions).values({
      id: sessionId,
      userId,
      token: `tok-${sessionId}`,
      expiresAt: new Date(now.getTime() + 3600_000),
      mfaVerifiedAt: now,
      activeGrantId: grantId,
      activeRole: role,
    });
    return {
      userId,
      ctx: {
        actor: {
          id: userId,
          email: `${role}@example.test`,
          name: `${role} user`,
          status: "active" as const,
          accountTier: role,
          switchEligible: false,
          homeGrantId: grantId,
          twoFactorEnabled: true,
          authzEpoch: 1,
        },
        session: {
          id: sessionId,
          userId,
          expiresAt: new Date(now.getTime() + 3600_000),
          absoluteExpiresAt: new Date(now.getTime() + 7200_000),
          lastActivityAt: now,
          mfaVerifiedAt: now,
          activeGrantId: grantId,
          activeRole: role,
          authzEpoch: 1,
          revokedAt: null,
        },
        activeGrant: {
          id: grantId,
          userId,
          role,
          scopeType,
          scopeKey,
          revokedAt: null,
        },
        requestId: randomUUID(),
        now,
      },
    };
  }

  it("M10 (ADS-01..04): enforces HTTPS destinations, dual independent approvals, slot disclosure, pause, and aggregate metrics", async () => {
    // Ensure clean owner slot if prior test created one: use admin + commercial staff + existing/new owner
    const staffCommercial = await createActor("staff", "commercial", "ads");
    const admin = await createActor("admin", "org", "org");

    // Reuse or create sole owner (002 enforces single active owner tier)
    const existingOwnerRes = await cmsDb.execute(sql`
      SELECT u.id, g.id AS grant_id
        FROM private_core.users u
        JOIN private_core.role_grants g ON g.user_id = u.id
       WHERE u.account_tier = 'owner' AND g.role = 'owner' AND g.revoked_at IS NULL
       LIMIT 1
    `);
    let ownerCtx: Record<string, unknown>;
    if (existingOwnerRes.rows.length > 0) {
      const r = existingOwnerRes.rows[0] as { id: string; grant_id: string };
      const sessId = randomUUID();
      const now = new Date();
      await cmsDb.insert(sessions).values({
        id: sessId,
        userId: r.id,
        token: `tok-${sessId}`,
        expiresAt: new Date(now.getTime() + 3600_000),
        mfaVerifiedAt: now,
        activeGrantId: r.grant_id,
        activeRole: "owner",
      });
      ownerCtx = {
        actor: {
          id: r.id,
          email: "owner@example.test",
          name: "Owner",
          status: "active",
          accountTier: "owner",
          switchEligible: true,
          homeGrantId: r.grant_id,
          twoFactorEnabled: true,
          authzEpoch: 1,
        },
        session: {
          id: sessId,
          userId: r.id,
          expiresAt: new Date(now.getTime() + 3600_000),
          absoluteExpiresAt: new Date(now.getTime() + 7200_000),
          lastActivityAt: now,
          mfaVerifiedAt: now,
          activeGrantId: r.grant_id,
          activeRole: "owner",
          authzEpoch: 1,
          revokedAt: null,
        },
        activeGrant: {
          id: r.grant_id,
          userId: r.id,
          role: "owner",
          scopeType: "org",
          scopeKey: "org",
          revokedAt: null,
        },
        requestId: randomUUID(),
        now,
      };
    } else {
      ownerCtx = (await createActor("owner", "org", "org")).ctx;
    }

    const adsSvc = createAdvertisingService({ db: cmsDb });
    const adv = (await adsSvc.createAdvertiser(staffCommercial.ctx as never, {
      name: "Kopi Kintamani UMKM",
      contactInfo: "umkm@example.test",
    })) as { id: string };

    const now = new Date();
    const startsAt = new Date(now.getTime() - 60_000).toISOString();
    const endsAt = new Date(now.getTime() + 3600_000).toISOString();

    await expect(
      adsSvc.createCampaign(staffCommercial.ctx as never, {
        advertiserId: adv.id,
        slotKey: "sidebar-top",
        title: "Iklan Tidak Aman",
        destinationUrl: "http://insecure.example/promo",
        mediaRef: "variants/banner-1.webp",
        startsAt,
        endsAt,
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_AD_DESTINATION" });

    const camp = (await adsSvc.createCampaign(staffCommercial.ctx as never, {
      advertiserId: adv.id,
      slotKey: "sidebar-top",
      title: "Promo Kopi Kintamani",
      destinationUrl: "https://kopi.example.test/promo",
      mediaRef: "variants/kopi-banner.webp",
      disclosureLabel: "Bersponsor",
      startsAt,
      endsAt,
    })) as { id: string };

    // Cannot activate before both approvals
    await expect(
      adsSvc.activateCampaign(admin.ctx as never, camp.id),
    ).rejects.toMatchObject({ code: "DUAL_APPROVAL_REQUIRED" });

    await adsSvc.approveCommercial(ownerCtx as never, camp.id);
    await adsSvc.approveEditorialSafety(admin.ctx as never, camp.id);
    await adsSvc.activateCampaign(admin.ctx as never, camp.id);

    const activeSlot = await getActiveAdSlot(portalDb, "sidebar-top", now);
    expect(activeSlot?.disclosure_label).toBe("Bersponsor");

    await recordAdAggregateEvent(analyticsDb, camp.id, "impression");
    await recordAdAggregateEvent(analyticsDb, camp.id, "click");
    const metricsRes = await cmsDb.execute(sql`
      SELECT impressions, clicks FROM analytics.ad_aggregate_metrics WHERE campaign_id = ${camp.id}::uuid
    `);
    expect(
      Number((metricsRes.rows[0] as { impressions: number }).impressions),
    ).toBe(1);
    expect(Number((metricsRes.rows[0] as { clicks: number }).clicks)).toBe(1);

    await adsSvc.pauseCampaign(staffCommercial.ctx as never, camp.id);
    expect(await getActiveAdSlot(portalDb, "sidebar-top", now)).toBeNull();
  });

  it("M11 (OPS-01..06): rejects unknown settings, keeps CMS maintenance isolated from portal, and gates analytics on consent", async () => {
    const admin = await createActor("admin", "org", "org");
    const opsSvc = createOpsSettingsService({ db: cmsDb });

    await expect(
      opsSvc.setSetting(admin.ctx as never, "unknown.secret.key", "x"),
    ).rejects.toMatchObject({ code: "UNKNOWN_SETTING_KEY" });

    await expect(
      opsSvc.setSetting(admin.ctx as never, "branding.preset", "neon-slop"),
    ).rejects.toMatchObject({ code: "INVALID_BRANDING_PRESET" });

    await opsSvc.setSetting(
      admin.ctx as never,
      "branding.preset",
      "high-contrast",
    );
    await opsSvc.setSetting(
      admin.ctx as never,
      "maintenance.cms_readonly",
      true,
    );

    expect(await opsSvc.isCmsMaintenanceReadonly()).toBe(true);
    const pubCfg = await getPublicSiteConfig(portalDb);
    expect(pubCfg["branding.preset"]).toBe("high-contrast");
    expect(pubCfg["maintenance.cms_readonly"]).toBeUndefined();

    expect(
      await recordConsentPageView(analyticsDb, "/artikel/uji", false),
    ).toBe(false);
    expect(await recordConsentPageView(analyticsDb, "/artikel/uji", true)).toBe(
      true,
    );

    const health = await getRedactedIntegrationHealth({
      cmsDb,
      publicDb: portalDb,
    });
    expect(health).toEqual({ ok: true, cmsDb: "up", publicDb: "up" });
  });

  it("M12 (INT-01..04): detects simulated tamper, avoids keyword false positives, and resolves alerts with approved restore", async () => {
    const admin = await createActor("admin", "org", "org");
    const sectionKey = `m12-sec-${randomUUID().slice(0, 8)}`;

    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE ops_owner");
      await client.query(
        `INSERT INTO ops.approved_render_manifests
          (section_key, version, navigation_digest, layout_digest, manifest, approved_by)
         VALUES ($1, 1, $2, $3, $4::jsonb, $5::uuid)`,
        [
          sectionKey,
          "a".repeat(64),
          "b".repeat(64),
          JSON.stringify({
            title: "Berita Anti-Judol Bangli",
            expectedSlugs: ["edukasi-bahaya-judi-online"],
            expectedNavLinks: [{ label: "Beranda", targetPath: "/" }],
          }),
          admin.userId,
        ],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const monitor = createExternalMonitorService({ integrityDb });

    // Legitimate anti-gambling news slug must pass with 0 false positives
    const cleanRun = await monitor.runMonitorCycle([
      {
        targetUrl: "/",
        snapshot: {
          sectionKey,
          title: "Berita Anti-Judol Bangli",
          articleSlugs: ["edukasi-bahaya-judi-online"],
          navLinks: [{ label: "Beranda", targetPath: "/" }],
        },
      },
    ]);
    expect(cleanRun.status).toBe("ok");
    expect(cleanRun.mismatchesFound).toBe(0);

    // Simulated unauthorized change triggers alert
    const alertRun = await monitor.runMonitorCycle([
      {
        targetUrl: "/",
        snapshot: {
          sectionKey,
          title: "Berita Anti-Judol Bangli",
          articleSlugs: ["slot-gacor-injected"],
          navLinks: [{ label: "Beranda", targetPath: "/" }],
        },
      },
    ]);
    expect(alertRun.status).toBe("alert");
    expect(alertRun.mismatchesFound).toBe(1);
    expect(alertRun.alertIds.length).toBe(1);

    const restoredRev = randomUUID();
    const resolved = await acknowledgeAndRestoreMonitorAlert(
      cmsDb,
      admin.ctx as never,
      { alertId: alertRun.alertIds[0]!, restoredRevisionId: restoredRev },
    );
    expect(resolved.restoredRevisionId).toBe(restoredRev);
  });
});
