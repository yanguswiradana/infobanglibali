"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";

export interface AdvertiserRow {
  id: string;
  name: string;
  status: string;
}

export interface CampaignRow {
  id: string;
  advertiser_id: string;
  slot_key: string;
  title: string;
  status: string;
  commercial_approved_by: string | null;
  editorial_approved_by: string | null;
}

export interface SettingRow {
  setting_key: string;
  value_json: unknown;
}

export interface IntegrityAlertRow {
  id: string;
  target_url: string;
  severity: string;
  diff_category: string;
  acknowledged_at: string | null;
  restored_revision_id: string | null;
}

export function OperasionalClient(props: {
  role: string;
  actorId: string;
  isAdminOrOwner: boolean;
  health: { ok: boolean; cmsDb: string; publicDb: string };
  initialAdvertisers: AdvertiserRow[];
  initialCampaigns: CampaignRow[];
  initialSettings: SettingRow[];
  initialAlerts: IntegrityAlertRow[];
}) {
  const [advertisers, setAdvertisers] = useState(props.initialAdvertisers);
  const [campaigns, setCampaigns] = useState(props.initialCampaigns);
  const [settings, setSettings] = useState(props.initialSettings);
  const [alerts, setAlerts] = useState(props.initialAlerts);
  const [statusMessage, setStatusMessage] = useState<string>("");

  const [advName, setAdvName] = useState("");
  const [advEmail, setAdvEmail] = useState("");

  const [campAdvId, setCampAdvId] = useState(
    props.initialAdvertisers[0]?.id ?? "",
  );
  const [campSlot, setCampSlot] = useState("sidebar-top");
  const [campTitle, setCampTitle] = useState("");
  const [campUrl, setCampUrl] = useState("https://");
  const [campMedia, setCampMedia] = useState("variants/ad-sample.webp");

  const [settingKey, setSettingKey] = useState("site.title");
  const [settingValue, setSettingValue] = useState("Info Bangli Bali");
  const [restoreRevId, setRestoreRevId] = useState("");

  const maintenanceReadonly = Boolean(
    settings.find((s) => s.setting_key === "maintenance.cms_readonly")
      ?.value_json,
  );

  async function callApi(path: string, method: string, body?: unknown) {
    const res = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json()) as {
      data?: Record<string, unknown>;
      error?: { code?: string; message?: string };
    };
    if (!res.ok) {
      throw new Error(json.error?.message ?? json.error?.code ?? "Gagal.");
    }
    return json.data ?? {};
  }

  async function handleCreateAdvertiser(e: FormEvent) {
    e.preventDefault();
    try {
      const created = (await callApi("/api/v1/ads/advertisers", "POST", {
        name: advName,
        contactInfo: advEmail,
      })) as unknown as AdvertiserRow;
      setAdvertisers((prev) => [created, ...prev]);
      if (!campAdvId) setCampAdvId(created.id);
      setAdvName("");
      setAdvEmail("");
      setStatusMessage("Pengiklan berhasil ditambahkan.");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Gagal.");
    }
  }

  async function handleCreateCampaign(e: FormEvent) {
    e.preventDefault();
    try {
      const now = Date.now();
      const created = (await callApi("/api/v1/ads/campaigns", "POST", {
        advertiserId: campAdvId,
        slotKey: campSlot,
        title: campTitle,
        destinationUrl: campUrl,
        mediaRef: campMedia,
        startsAt: new Date(now - 60_000).toISOString(),
        endsAt: new Date(now + 7 * 86_400_000).toISOString(),
      })) as unknown as CampaignRow;
      setCampaigns((prev) => [created, ...prev]);
      setCampTitle("");
      setStatusMessage("Kampanye iklan dibuat (menunggu persetujuan ganda).");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Gagal.");
    }
  }

  async function handleCampaignAction(
    id: string,
    action: "approve-commercial" | "approve-editorial" | "activate" | "pause",
  ) {
    try {
      if (action === "approve-commercial") {
        await callApi(`/api/v1/ads/campaigns/${id}/approve`, "POST", {
          kind: "commercial",
        });
      } else if (action === "approve-editorial") {
        await callApi(`/api/v1/ads/campaigns/${id}/approve`, "POST", {
          kind: "editorial",
        });
      } else if (action === "activate") {
        await callApi(`/api/v1/ads/campaigns/${id}/activate`, "POST", {});
        setCampaigns((prev) =>
          prev.map((c) => (c.id === id ? { ...c, status: "active" } : c)),
        );
      } else {
        await callApi(`/api/v1/ads/campaigns/${id}/pause`, "POST", {});
        setCampaigns((prev) =>
          prev.map((c) => (c.id === id ? { ...c, status: "paused" } : c)),
        );
      }
      setStatusMessage(`Aksi ${action} berhasil.`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Gagal.");
    }
  }

  async function handleToggleMaintenance() {
    try {
      const nextValue = !maintenanceReadonly;
      await callApi("/api/v1/ops/settings", "PUT", {
        key: "maintenance.cms_readonly",
        value: nextValue,
      });
      setSettings((prev) => {
        const filtered = prev.filter(
          (s) => s.setting_key !== "maintenance.cms_readonly",
        );
        return [
          ...filtered,
          { setting_key: "maintenance.cms_readonly", value_json: nextValue },
        ];
      });
      setStatusMessage(
        `Mode baca-saja CMS ${nextValue ? "diaktifkan" : "dinonaktifkan"}.`,
      );
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Gagal.");
    }
  }

  async function handleUpdateSetting(e: FormEvent) {
    e.preventDefault();
    try {
      const parsedValue =
        settingKey.startsWith("feature.") ||
        settingKey === "maintenance.cms_readonly"
          ? settingValue === "true"
          : settingValue;
      await callApi("/api/v1/ops/settings", "PUT", {
        key: settingKey,
        value: parsedValue,
      });
      setSettings((prev) => [
        ...prev.filter((s) => s.setting_key !== settingKey),
        { setting_key: settingKey, value_json: parsedValue },
      ]);
      setStatusMessage(`Pengaturan ${settingKey} disimpan.`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Gagal.");
    }
  }

  async function handleResolveAlert(alertId: string) {
    try {
      await callApi(`/api/v1/ops/integrity/alerts/${alertId}/resolve`, "POST", {
        restoredRevisionId: restoreRevId,
      });
      setAlerts((prev) =>
        prev.map((a) =>
          a.id === alertId
            ? {
                ...a,
                acknowledged_at: new Date().toISOString(),
                restored_revision_id: restoreRevId,
              }
            : a,
        ),
      );
      setStatusMessage("Alert integritas berhasil diselesaikan.");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Gagal.");
    }
  }

  return (
    <>
      <p>
        <Link href="/">Beranda</Link> / Operasional
      </p>
      <h1>Operasional, Iklan &amp; Integritas</h1>
      <p>
        Peran aktif: <strong>{props.role}</strong> | Kesehatan sistem:{" "}
        <strong>{props.health.ok ? "Normal" : "Terganggu"}</strong> (CMS:{" "}
        {props.health.cmsDb}, Portal: {props.health.publicDb})
      </p>

      {statusMessage ? (
        <p role="status" className="panel">
          {statusMessage}
        </p>
      ) : null}

      <section className="panel" aria-label="Manajemen Iklan (M10)">
        <h2>Manajemen Iklan (M10)</h2>
        <form onSubmit={handleCreateAdvertiser}>
          <label htmlFor="adv-name">Nama Pengiklan</label>
          <input
            id="adv-name"
            value={advName}
            onChange={(e) => setAdvName(e.target.value)}
            required
          />
          <label htmlFor="adv-email">Kontak / Email</label>
          <input
            id="adv-email"
            value={advEmail}
            onChange={(e) => setAdvEmail(e.target.value)}
          />
          <button type="submit">Tambah Pengiklan</button>
        </form>

        <form onSubmit={handleCreateCampaign}>
          <label htmlFor="camp-adv">Pengiklan</label>
          <select
            id="camp-adv"
            value={campAdvId}
            onChange={(e) => setCampAdvId(e.target.value)}
          >
            {advertisers.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <label htmlFor="camp-slot">Slot</label>
          <select
            id="camp-slot"
            value={campSlot}
            onChange={(e) => setCampSlot(e.target.value)}
          >
            <option value="header-banner">header-banner</option>
            <option value="sidebar-top">sidebar-top</option>
            <option value="in-article">in-article</option>
            <option value="footer-banner">footer-banner</option>
          </select>
          <label htmlFor="camp-title">Judul Kampanye</label>
          <input
            id="camp-title"
            value={campTitle}
            onChange={(e) => setCampTitle(e.target.value)}
            required
          />
          <label htmlFor="camp-url">URL Tujuan (HTTPS)</label>
          <input
            id="camp-url"
            value={campUrl}
            onChange={(e) => setCampUrl(e.target.value)}
            required
          />
          <label htmlFor="camp-media">Referensi Media</label>
          <input
            id="camp-media"
            value={campMedia}
            onChange={(e) => setCampMedia(e.target.value)}
            required
          />
          <button type="submit">Buat Kampanye</button>
        </form>

        <ul>
          {campaigns.map((c) => (
            <li key={c.id}>
              <strong>{c.title}</strong> ({c.slot_key}) — status:{" "}
              <span>{c.status}</span>{" "}
              <button
                type="button"
                onClick={() => handleCampaignAction(c.id, "approve-commercial")}
              >
                Setujui Komersial
              </button>{" "}
              <button
                type="button"
                onClick={() => handleCampaignAction(c.id, "approve-editorial")}
              >
                Setujui Editorial
              </button>{" "}
              <button
                type="button"
                onClick={() => handleCampaignAction(c.id, "activate")}
              >
                Aktifkan
              </button>{" "}
              <button
                type="button"
                onClick={() => handleCampaignAction(c.id, "pause")}
              >
                Jeda
              </button>
            </li>
          ))}
        </ul>
      </section>

      {props.isAdminOrOwner ? (
        <>
          <section className="panel" aria-label="Pengaturan Operasional (M11)">
            <h2>Pengaturan Operasional &amp; Maintenance (M11)</h2>
            <p>
              Mode baca-saja CMS:{" "}
              <strong>{maintenanceReadonly ? "AKTIF" : "NONAKTIF"}</strong>{" "}
              <button type="button" onClick={handleToggleMaintenance}>
                {maintenanceReadonly
                  ? "Matikan Mode Maintenance"
                  : "Aktifkan Mode Maintenance"}
              </button>
            </p>
            <form onSubmit={handleUpdateSetting}>
              <label htmlFor="ops-key">Kunci Pengaturan</label>
              <select
                id="ops-key"
                value={settingKey}
                onChange={(e) => setSettingKey(e.target.value)}
              >
                <option value="site.title">site.title</option>
                <option value="site.tagline">site.tagline</option>
                <option value="branding.preset">branding.preset</option>
                <option value="feature.search_suggest">
                  feature.search_suggest
                </option>
                <option value="feature.ads_enabled">feature.ads_enabled</option>
                <option value="feature.complaints_enabled">
                  feature.complaints_enabled
                </option>
              </select>
              <label htmlFor="ops-val">Nilai</label>
              <input
                id="ops-val"
                value={settingValue}
                onChange={(e) => setSettingValue(e.target.value)}
                required
              />
              <button type="submit">Simpan Pengaturan</button>
            </form>
          </section>

          <section className="panel" aria-label="Monitoring Integritas (M12)">
            <h2>Monitoring Integritas Konten (M12)</h2>
            <label htmlFor="restore-rev-id">
              UUID Revisi Terverifikasi untuk Pemulihan
            </label>
            <input
              id="restore-rev-id"
              value={restoreRevId}
              onChange={(e) => setRestoreRevId(e.target.value)}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            />
            <ul>
              {alerts.length === 0 ? (
                <li>Tidak ada alert integritas tercatat.</li>
              ) : (
                alerts.map((a) => (
                  <li key={a.id}>
                    <strong>[{a.severity}]</strong> {a.diff_category} —{" "}
                    {a.target_url}{" "}
                    {a.acknowledged_at ? (
                      <span>(Selesai)</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleResolveAlert(a.id)}
                      >
                        Selesaikan Alert
                      </button>
                    )}
                  </li>
                ))
              )}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
