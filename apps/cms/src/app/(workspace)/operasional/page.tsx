import Link from "next/link";
import { sql } from "drizzle-orm";
import { getRedactedIntegrationHealth } from "@ibb/auth";
import { getCmsRuntime } from "@/lib/runtime";
import { workspaceSession } from "@/lib/workspace";
import {
  OperasionalClient,
  type AdvertiserRow,
  type CampaignRow,
  type IntegrityAlertRow,
  type SettingRow,
} from "./operasional-client";

export const dynamic = "force-dynamic";

export default async function OperasionalPage() {
  const { actor, activeGrant } = await workspaceSession();
  const isAdminOrOwner =
    activeGrant.role === "owner" || activeGrant.role === "admin";
  const isCommercialStaff =
    activeGrant.role === "staff" && activeGrant.scopeType === "commercial";

  if (!isAdminOrOwner && !isCommercialStaff) {
    return (
      <>
        <p>
          <Link href="/">Beranda</Link> / Operasional
        </p>
        <h1>Operasional, Iklan &amp; Integritas</h1>
        <section className="panel" aria-label="Akses ditolak">
          <h2>Akses ditolak</h2>
          <p>
            Peran aktif Anda tidak memiliki izin komersial atau operasional.
          </p>
        </section>
      </>
    );
  }

  const runtime = getCmsRuntime();

  const [advRes, campRes, health] = await Promise.all([
    runtime.db.execute(sql`
      SELECT id, name, status
        FROM private_core.ad_advertisers
       ORDER BY created_at DESC
       LIMIT 20
    `),
    runtime.db.execute(sql`
      SELECT id, advertiser_id, slot_key, title, status,
             commercial_approved_by, editorial_approved_by
        FROM private_core.ad_campaigns
       ORDER BY created_at DESC
       LIMIT 20
    `),
    getRedactedIntegrationHealth({
      cmsDb: runtime.db,
      publicDb: runtime.publicDb,
    }),
  ]);

  let settings: SettingRow[] = [];
  let alerts: IntegrityAlertRow[] = [];

  if (isAdminOrOwner) {
    const [settingsRes, alertsRes] = await Promise.all([
      runtime.db.execute(sql`
        SELECT setting_key, value_json
          FROM private_core.system_settings
         ORDER BY setting_key ASC
      `),
      runtime.db.execute(sql`
        SELECT id, target_url, severity, diff_category,
               acknowledged_at, restored_revision_id
          FROM ops.integrity_alerts
         ORDER BY created_at DESC
         LIMIT 20
      `),
    ]);
    settings = settingsRes.rows as unknown as SettingRow[];
    alerts = alertsRes.rows as unknown as IntegrityAlertRow[];
  }

  return (
    <OperasionalClient
      role={activeGrant.role}
      actorId={actor.id}
      isAdminOrOwner={isAdminOrOwner}
      health={health}
      initialAdvertisers={advRes.rows as unknown as AdvertiserRow[]}
      initialCampaigns={campRes.rows as unknown as CampaignRow[]}
      initialSettings={settings}
      initialAlerts={alerts}
    />
  );
}
