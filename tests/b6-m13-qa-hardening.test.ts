import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
  AuthHttpError,
  createOpsSettingsService,
  type AuthenticatedContext,
} from "../packages/auth/src/server.js";

let mockRuntime: Record<string, unknown>;

vi.mock("@/lib/runtime", () => ({
  getCmsRuntime: () => mockRuntime,
}));

import { POST as createAdvertiserRoute } from "../apps/cms/src/app/api/v1/ads/advertisers/route.js";
import { POST as createCampaignRoute } from "../apps/cms/src/app/api/v1/ads/campaigns/route.js";
import { POST as approveCampaignRoute } from "../apps/cms/src/app/api/v1/ads/campaigns/[id]/approve/route.js";
import { POST as activateCampaignRoute } from "../apps/cms/src/app/api/v1/ads/campaigns/[id]/activate/route.js";
import { POST as pauseCampaignRoute } from "../apps/cms/src/app/api/v1/ads/campaigns/[id]/pause/route.js";
import { GET as getPublicAdSlotRoute } from "../apps/cms/src/app/api/v1/public/ads/[slotKey]/route.js";
import { POST as recordAdEventRoute } from "../apps/cms/src/app/api/v1/public/ads/[slotKey]/events/route.js";
import { PUT as updateOpsSettingRoute } from "../apps/cms/src/app/api/v1/ops/settings/route.js";
import { GET as getOpsHealthRoute } from "../apps/cms/src/app/api/v1/ops/health/route.js";
import { GET as getPublicConfigRoute } from "../apps/cms/src/app/api/v1/public/config/route.js";
import { POST as recordPageviewRoute } from "../apps/cms/src/app/api/v1/public/analytics/pageview/route.js";
import { POST as resolveAlertRoute } from "../apps/cms/src/app/api/v1/ops/integrity/alerts/[id]/resolve/route.js";

const ORIGIN = "http://127.0.0.1:3002";

describe("Batch 6 M13 QA & Security Hardening (QA-01..QA-04, SEC-01..20)", () => {
  let migratorPool: Pool;
  let cmsPool: Pool;
  let portalPool: Pool;
  let integrityPool: Pool;
  let analyticsPool: Pool;
  let cmsDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let portalDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let integrityDb: ReturnType<typeof drizzle<typeof cmsSchema>>;
  let analyticsDb: ReturnType<typeof drizzle<typeof cmsSchema>>;

  const contexts = new Map<string, AuthenticatedContext>();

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
      workspaceRoot: process.cwd(),
    });

    cmsDb = drizzle(cmsPool, { schema: cmsSchema });
    portalDb = drizzle(portalPool, { schema: cmsSchema });
    integrityDb = drizzle(integrityPool, { schema: cmsSchema });
    analyticsDb = drizzle(analyticsPool, { schema: cmsSchema });

    await cmsDb.execute(
      sql`UPDATE private_core.system_settings SET value_json = 'false'::jsonb WHERE setting_key = 'maintenance.cms_readonly'`,
    );

    mockRuntime = {
      db: cmsDb,
      pool: cmsPool,
      publicDb: portalDb,
      publicPool: portalPool,
      analyticsDb,
      analyticsPool,
      allowedOrigins: [ORIGIN],
      baseURL: ORIGIN,
      trustProxyHeaders: false,
      authService: {
        requireAuthenticatedSession: async (headers: Headers) => {
          const token = headers.get("x-test-actor");
          const ctx = token ? contexts.get(token) : undefined;
          if (!ctx) {
            throw new AuthHttpError(401, "UNAUTHENTICATED", "Auth required.");
          }
          return ctx;
        },
      },
    };
  });

  afterAll(async () => {
    await cmsDb
      ?.execute(
        sql`UPDATE private_core.system_settings SET value_json = 'false'::jsonb WHERE setting_key = 'maintenance.cms_readonly'`,
      )
      .catch(() => undefined);
    await Promise.all([
      migratorPool?.end(),
      cmsPool?.end(),
      portalPool?.end(),
      integrityPool?.end(),
      analyticsPool?.end(),
    ]);
  });

  async function seedActor(
    key: string,
    role: "owner" | "admin" | "staff",
  ): Promise<AuthenticatedContext> {
    let userId = randomUUID();
    let grantId = randomUUID();
    const sessionId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 3600_000);
    const scopeType =
      role === "owner" || role === "admin" ? "org" : "commercial";
    const scopeKey = scopeType === "org" ? "org" : "ads";

    if (role === "owner") {
      const existing = await cmsDb.execute(sql`
        SELECT u.id AS user_id, g.id AS grant_id
          FROM private_core.users u
          JOIN private_core.role_grants g ON g.user_id = u.id
         WHERE u.account_tier = 'owner'
           AND g.role = 'owner'
           AND g.revoked_at IS NULL
         LIMIT 1
      `);
      if (existing.rows.length > 0) {
        const row = existing.rows[0] as { user_id: string; grant_id: string };
        userId = row.user_id;
        grantId = row.grant_id;
      } else {
        await cmsDb.insert(users).values({
          id: userId,
          email: `m13-${key}-${userId.slice(0, 8)}@infobanglibali.test`,
          name: `M13 ${key}`,
          status: "active",
          accountTier: role,
          twoFactorEnabled: true,
        });
        await cmsDb.insert(roleGrants).values({
          id: grantId,
          userId,
          role,
          scopeType,
          scopeKey,
          grantedByUserId: userId,
        });
      }
    } else {
      await cmsDb.insert(users).values({
        id: userId,
        email: `m13-${key}-${userId.slice(0, 8)}@infobanglibali.test`,
        name: `M13 ${key}`,
        status: "active",
        accountTier: role,
        twoFactorEnabled: true,
      });
      await cmsDb.insert(roleGrants).values({
        id: grantId,
        userId,
        role,
        scopeType,
        scopeKey,
        grantedByUserId: userId,
      });
    }
    await cmsDb.insert(sessions).values({
      id: sessionId,
      userId,
      token: `tok-m13-${sessionId}`,
      activeRole: role,
      activeGrantId: grantId,
      mfaVerifiedAt: now,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });

    const ctx: AuthenticatedContext = {
      requestId: `req-${randomUUID()}`,
      now,
      actor: {
        id: userId,
        email: `m13-${key}@infobanglibali.test`,
        name: `M13 ${key}`,
        status: "active",
        accountTier: role,
        switchEligible: false,
        homeGrantId: grantId,
        twoFactorEnabled: true,
        authzEpoch: 1,
      },
      session: {
        id: sessionId,
        userId,
        expiresAt,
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
        status: "active",
        expiresAt: null,
        revokedAt: null,
      },
    };
    contexts.set(key, ctx);
    return ctx;
  }

  function jsonRequest(
    path: string,
    method: string,
    body?: unknown,
    actorKey?: string,
  ): Request {
    const headers = new Headers({
      Origin: ORIGIN,
      "Content-Type": "application/json",
    });
    if (actorKey) headers.set("x-test-actor", actorKey);
    return new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  it("QA-01/SEC: exercises full M10-M12 HTTP routes, maintenance lock, RBAC denials, and portal_reader isolation", async () => {
    await seedActor("owner", "owner");
    const admin1 = await seedActor("admin1", "admin");
    const admin2 = await seedActor("admin2", "admin");
    const staff = await seedActor("staff", "staff");

    // 1. M10 Advertiser -> Campaign (staff/commercial) -> Dual Approval (owner + admin2) -> Activate -> Public Slot -> Event -> Pause
    const advRes = await createAdvertiserRoute(
      jsonRequest(
        "/api/v1/ads/advertisers",
        "POST",
        { name: "Kintamani Roastery", contactEmail: "ads@kintamani.test" },
        "staff",
      ),
    );
    expect(advRes.status).toBe(201);
    const advJson = (await advRes.json()) as { data: { id: string } };

    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    const campRes = await createCampaignRoute(
      jsonRequest(
        "/api/v1/ads/campaigns",
        "POST",
        {
          advertiserId: advJson.data.id,
          slotKey: "sidebar-top",
          title: "Kopi Kintamani",
          destinationUrl: "https://kintamani.example.com/promo",
          mediaRef: "variants/kintamani-banner.webp",
          startsAt,
          endsAt,
        },
        "staff",
      ),
    );
    expect(campRes.status).toBe(201);
    const campJson = (await campRes.json()) as { data: { id: string } };
    const campaignId = campJson.data.id;

    // Commercial approval by owner
    const commApproveRes = await approveCampaignRoute(
      jsonRequest(
        `/api/v1/ads/campaigns/${campaignId}/approve`,
        "POST",
        { kind: "commercial" },
        "owner",
      ),
      { params: Promise.resolve({ id: campaignId }) },
    );
    expect(commApproveRes.status).toBe(200);

    // Self-approval for editorial MUST fail (403)
    const selfEditorialRes = await approveCampaignRoute(
      jsonRequest(
        `/api/v1/ads/campaigns/${campaignId}/approve`,
        "POST",
        { kind: "editorial" },
        "owner",
      ),
      { params: Promise.resolve({ id: campaignId }) },
    );
    expect(selfEditorialRes.status).toBe(403);

    // Editorial approval by independent admin2 succeeds
    const edApproveRes = await approveCampaignRoute(
      jsonRequest(
        `/api/v1/ads/campaigns/${campaignId}/approve`,
        "POST",
        { kind: "editorial" },
        "admin2",
      ),
      { params: Promise.resolve({ id: campaignId }) },
    );
    expect(edApproveRes.status).toBe(200);

    // Activate campaign
    const actRes = await activateCampaignRoute(
      jsonRequest(
        `/api/v1/ads/campaigns/${campaignId}/activate`,
        "POST",
        {},
        "admin1",
      ),
      { params: Promise.resolve({ id: campaignId }) },
    );
    expect(actRes.status).toBe(200);

    // Public slot read via portal_reader
    const slotRes = await getPublicAdSlotRoute(
      new Request(`${ORIGIN}/api/v1/public/ads/sidebar-top`),
      { params: Promise.resolve({ slotKey: "sidebar-top" }) },
    );
    expect(slotRes.status).toBe(200);
    const slotJson = (await slotRes.json()) as {
      data: { slot: { campaign_id: string } | null };
    };
    expect(slotJson.data.slot?.campaign_id).toBe(campaignId);

    // Public ad event ingest via analyticsDb
    const evRes = await recordAdEventRoute(
      jsonRequest(`/api/v1/public/ads/sidebar-top/events`, "POST", {
        eventKind: "impression",
      }),
      { params: Promise.resolve({ slotKey: "sidebar-top" }) },
    );
    expect(evRes.status).toBe(202);

    // Pause campaign
    const pauseRes = await pauseCampaignRoute(
      jsonRequest(
        `/api/v1/ads/campaigns/${campaignId}/pause`,
        "POST",
        {},
        "admin1",
      ),
      { params: Promise.resolve({ id: campaignId }) },
    );
    expect(pauseRes.status).toBe(200);

    // 2. M11 Settings validation, maintenance readonly lock, notifications RBAC, consent analytics, redacted health
    const badTitleRes = await updateOpsSettingRoute(
      jsonRequest(
        "/api/v1/ops/settings",
        "PUT",
        { key: "site.title", value: true },
        "admin1",
      ),
    );
    expect(badTitleRes.status).toBe(422);

    const maintOnRes = await updateOpsSettingRoute(
      jsonRequest(
        "/api/v1/ops/settings",
        "PUT",
        { key: "maintenance.cms_readonly", value: true },
        "admin1",
      ),
    );
    expect(maintOnRes.status).toBe(200);

    // CMS mutation blocked while maintenance.cms_readonly = true
    const blockedAdvRes = await createAdvertiserRoute(
      jsonRequest(
        "/api/v1/ads/advertisers",
        "POST",
        { name: "Blocked During Maintenance" },
        "admin1",
      ),
    );
    expect(blockedAdvRes.status).toBe(503);
    const blockedJson = (await blockedAdvRes.json()) as {
      error: { code: string };
    };
    expect(blockedJson.error.code).toBe("CMS_MAINTENANCE_READONLY");

    // Public config still serves 200 during CMS maintenance
    const pubCfgRes = await getPublicConfigRoute(
      new Request(`${ORIGIN}/api/v1/public/config`),
    );
    expect(pubCfgRes.status).toBe(200);

    // Turn maintenance off
    const maintOffRes = await updateOpsSettingRoute(
      jsonRequest(
        "/api/v1/ops/settings",
        "PUT",
        { key: "maintenance.cms_readonly", value: false },
        "admin1",
      ),
    );
    expect(maintOffRes.status).toBe(200);

    // Notification RBAC: staff denied, admin allowed
    const opsSvc = createOpsSettingsService({ db: cmsDb });
    await expect(
      opsSvc.enqueueNotification(staff, {
        recipientUserId: admin1.actor.id,
        channel: "in_app",
        eventType: "test",
        payload: {},
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "OPS_NOTIFICATION_FORBIDDEN",
    });

    const notif = await opsSvc.enqueueNotification(admin1, {
      recipientUserId: admin2.actor.id,
      channel: "in_app",
      eventType: "qa.hardening",
      payload: { ok: true },
    });
    expect(notif).toBeTruthy();

    // Consent-gated pageview
    const noConsentRes = await recordPageviewRoute(
      jsonRequest("/api/v1/public/analytics/pageview", "POST", {
        path: "/artikel/bangli-hari-ini",
        hasConsent: false,
      }),
    );
    expect(noConsentRes.status).toBe(202);
    expect(
      ((await noConsentRes.json()) as { data: { recorded: boolean } }).data
        .recorded,
    ).toBe(false);

    const withConsentRes = await recordPageviewRoute(
      jsonRequest("/api/v1/public/analytics/pageview", "POST", {
        path: "/artikel/bangli-hari-ini",
        hasConsent: true,
      }),
    );
    expect(withConsentRes.status).toBe(202);
    expect(
      ((await withConsentRes.json()) as { data: { recorded: boolean } }).data
        .recorded,
    ).toBe(true);

    // Redacted health
    const healthRes = await getOpsHealthRoute(
      jsonRequest("/api/v1/ops/health", "GET", undefined, "admin1"),
    );
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain("postgres://");
    expect(healthText).not.toContain("password");

    // 3. M12 Integrity alert resolve via HTTP route
    const runRow = await integrityDb.execute(sql`
      SELECT ops.record_monitor_run(1, 1, 0, 12, 'alert', '{}'::jsonb) AS run_id
    `);
    const runId = (runRow.rows[0] as { run_id: string }).run_id;
    const alertRow = await integrityDb.execute(sql`
      SELECT ops.emit_integrity_alert(
        ${runId}::uuid,
        'https://infobanglibali.test/artikel/m13-check',
        'critical',
        'HASH_MISMATCH',
        'M13 HTTP resolve test'
      ) AS alert_id
    `);
    const alertId = (alertRow.rows[0] as { alert_id: string }).alert_id;
    const restoredRevId = randomUUID();

    const resolveRes = await resolveAlertRoute(
      jsonRequest(
        `/api/v1/ops/integrity/alerts/${alertId}/resolve`,
        "POST",
        { restoredRevisionId: restoredRevId },
        "admin1",
      ),
      { params: Promise.resolve({ id: alertId }) },
    );
    expect(resolveRes.status).toBe(200);

    // 4. portal_reader cannot write to private_core or analytics
    await expect(
      portalDb.execute(
        sql`INSERT INTO private_core.advertisers (name, status, created_by) VALUES ('X', 'active', ${admin1.actor.id}::uuid)`,
      ),
    ).rejects.toThrow();
    await expect(
      portalDb.execute(
        sql`SELECT analytics.record_consent_page_view('/x', true)`,
      ),
    ).rejects.toThrow();
  });
});
