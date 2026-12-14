/**
 * Pratinjau terbit dan persetujuan M07 (Jalur D, UI saja).
 *
 * Permukaan pratinjau memakai perender yang sudah ada (contentBlocks dari
 * layar editorial) — tidak ada perender baru. Pratinjau tidak disimpan
 * (no-store): diambil ulang memakai sesi, tidak diindeks, dicabut saat
 * penarikan atau penggantian revisi. Kepala no-store/cache disiapkan
 * lapisan rute; UI hanya menjelaskan dan menghitung mundur kedaluwarsa.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  APPROVAL_STAGE_LABEL,
  contentBlocks,
  describeApiError,
  diffRevisions,
  formatDateTime,
  getApprovalState,
  getPreview,
  recordApproval,
  REVIEW_STATE_LABEL,
  type ApprovalEvaluation,
  type DiffResult,
  type Preview,
} from "../editorial/api";
import { formatSisaWaktu } from "@/lib/m07-sections";

const GRANT_TTL_DETIK = 15 * 60;

export function PratinjauClient({
  role,
  actorId,
  grantScopeType,
  grantScopeKey,
}: {
  role: string;
  actorId: string;
  grantScopeType: string;
  grantScopeKey: string;
}) {
  const [articleId, setArticleId] = useState("");
  const [revisionNo, setRevisionNo] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [approval, setApproval] = useState<ApprovalEvaluation | null>(null);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [diffTo, setDiffTo] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fakta, setFakta] = useState(false);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const liveRegion = useRef<HTMLParagraphElement>(null);

  const sisaDetik =
    loadedAt === null
      ? null
      : Math.max(0, GRANT_TTL_DETIK - Math.floor((nowMs - loadedAt) / 1000));

  useEffect(() => {
    if (loadedAt === null) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [loadedAt]);

  const muat = useCallback(async () => {
    const id = articleId.trim();
    if (!id) {
      setError("Masukkan ID artikel (UUID) terlebih dahulu.");
      return;
    }
    const rev = revisionNo.trim() ? Number(revisionNo.trim()) : undefined;
    if (revisionNo.trim() && (!Number.isInteger(rev) || (rev as number) < 1)) {
      setError("Nomor revisi harus bilangan bulat mulai dari 1.");
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    setDiff(null);
    try {
      const hasil = await getPreview(id, rev);
      setPreview(hasil);
      setLoadedAt(Date.now());
      setNowMs(Date.now());
      try {
        const nilai = await getApprovalState(id, hasil.id);
        setApproval(nilai);
      } catch {
        setApproval(null);
      }
      setNotice("Pratinjau dimuat memakai sesi Anda dan tidak disimpan.");
    } catch (err) {
      setPreview(null);
      setApproval(null);
      setLoadedAt(null);
      setError(describeApiError(err).message);
    } finally {
      setLoading(false);
    }
  }, [articleId, revisionNo]);

  const bandingkan = useCallback(async () => {
    if (!preview || !diffTo.trim()) return;
    const tujuan = Number(diffTo.trim());
    if (!Number.isInteger(tujuan) || tujuan < 1) {
      setError("Revisi pembanding harus bilangan bulat mulai dari 1.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const hasil = await diffRevisions(
        preview.articleId,
        preview.revisionNo,
        tujuan,
      );
      setDiff(hasil);
    } catch (err) {
      setError(describeApiError(err).message);
    } finally {
      setBusy(false);
    }
  }, [diffTo, preview]);

  async function setujuiTahap() {
    if (!preview || !approval) return;
    const berikut = approval.missingStages[0];
    if (!berikut) {
      setNotice("Semua tahap persetujuan sudah selesai.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await recordApproval(preview.articleId, {
        revisionId: preview.id,
        stage: berikut,
        ...(fakta ? { factsVerified: true } : {}),
      });
      setNotice(`Persetujuan ${APPROVAL_STAGE_LABEL[berikut]} tercatat.`);
      const nilai = await getApprovalState(preview.articleId, preview.id);
      setApproval(nilai);
    } catch (err) {
      setError(describeApiError(err).message);
    } finally {
      setBusy(false);
    }
  }

  const tahapBerikut = approval?.missingStages[0] ?? null;
  const perluFakta = tahapBerikut === "high2" || tahapBerikut === "breaking2";
  const kedaluwarsa = sisaDetik !== null && sisaDetik <= 0;

  return (
    <>
      <p>
        <a href="/">Beranda</a> / Pratinjau terbit
      </p>
      <h1>Pratinjau terbit</h1>
      <p role="note">
        <small>
          Pratinjau terikat revisi, satu-kali pakai, kedaluwarsa ≤ 15 menit, dan
          dicabut saat penarikan atau penggantian revisi. Tidak diindeks dan
          tidak disimpan di peramban.
        </small>
      </p>

      <section className="panel" aria-label="Grant peninjau">
        <h2>Grant peninjau aktif</h2>
        <dl>
          <dt>Pengguna</dt>
          <dd>{actorId}</dd>
          <dt>Peran</dt>
          <dd>{role}</dd>
          <dt>Cakupan</dt>
          <dd>
            {grantScopeType}:{grantScopeKey}
          </dd>
          <dt>Masa berlaku pratinjau</dt>
          <dd aria-live="polite" ref={liveRegion}>
            {sisaDetik === null
              ? "Belum dimuat — hitung mundur berjalan setelah pratinjau dibuka."
              : kedaluwarsa
                ? "Kedaluwarsa — muat ulang pratinjau untuk sesi baru."
                : `Berakhir dalam ${formatSisaWaktu(sisaDetik)}.`}
          </dd>
        </dl>
      </section>

      <section className="panel" aria-label="Buka pratinjau">
        <h2>Buka pratinjau</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void muat();
          }}
        >
          <label>
            ID artikel (UUID)
            <input
              value={articleId}
              onChange={(e) => setArticleId(e.target.value)}
              placeholder="00000000-0000-0000-0000-000000000000"
              maxLength={36}
              required
            />
          </label>
          <label>
            Revisi (opsional, kosongkan untuk revisi kerja)
            <input
              value={revisionNo}
              onChange={(e) => setRevisionNo(e.target.value)}
              inputMode="numeric"
              maxLength={6}
              placeholder="mis. 3"
            />
          </label>
          <div className="row">
            <button type="submit" disabled={loading}>
              {loading ? "Memuat…" : "Muat pratinjau"}
            </button>
          </div>
        </form>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
      </section>

      {preview && (
        <section className="panel" aria-label="Pratinjau revisi">
          <h2>
            Pratinjau — {preview.title} (revisi {preview.revisionNo})
          </h2>
          <p>
            <small>
              Status {REVIEW_STATE_LABEL[preview.reviewState]} · digest{" "}
              {preview.contentHash.slice(0, 16)}… ·{" "}
              {preview.embargoAt
                ? `Embargo ${formatDateTime(preview.embargoAt)}`
                : "Tanpa embargo"}
            </small>
          </p>
          {kedaluwarsa && (
            <p role="alert">
              Sesi pratinjau kedaluwarsa. Muat ulang untuk melanjutkan
              peninjauan.
            </p>
          )}
          <article aria-label="Isi pratinjau">
            <h3>{preview.title}</h3>
            <p>{preview.summary || "—"}</p>
            {contentBlocks(preview.content).map((paragraf, index) => (
              <p key={index}>{paragraf}</p>
            ))}
            <p>
              <small>
                Risiko:{" "}
                {preview.riskFlags.length > 0
                  ? preview.riskFlags.join(", ")
                  : "tidak ada tanda risiko"}
              </small>
            </p>
          </article>

          <h3>Persetujuan revisi ini</h3>
          {approval ? (
            <>
              <ul>
                {approval.requiredStages.map((stage) => (
                  <li key={stage}>
                    <strong>{APPROVAL_STAGE_LABEL[stage]}</strong> —{" "}
                    {approval.recordedStages.includes(stage)
                      ? "selesai"
                      : "menunggu"}
                  </li>
                ))}
              </ul>
              {approval.blocked && (
                <p role="alert">
                  {approval.blockedReason ?? "Persetujuan diblokir."}
                </p>
              )}
              {perluFakta && (
                <label className="row">
                  <input
                    type="checkbox"
                    checked={fakta}
                    onChange={(e) => setFakta(e.target.checked)}
                  />{" "}
                  Fakta utama telah terverifikasi
                </label>
              )}
              <div className="row">
                <button
                  type="button"
                  onClick={() => void setujuiTahap()}
                  disabled={
                    busy ||
                    approval.blocked ||
                    approval.stageComplete ||
                    kedaluwarsa
                  }
                  aria-describedby="alasan-pratinjau-setuju"
                >
                  {busy ? "Menyimpan…" : "Setujui tahap berikutnya"}
                </button>
              </div>
              <p id="alasan-pratinjau-setuju">
                <small>
                  {approval.stageComplete
                    ? "Semua tahap selesai."
                    : `Tahap berikutnya: ${tahapBerikut ? APPROVAL_STAGE_LABEL[tahapBerikut] : "—"}.`}
                </small>
              </p>
            </>
          ) : (
            <p role="status">Status persetujuan tidak tersedia.</p>
          )}

          <h3>Banding revisi (diff)</h3>
          <div className="row">
            <label>
              Bandingkan ke revisi
              <input
                value={diffTo}
                onChange={(e) => setDiffTo(e.target.value)}
                inputMode="numeric"
                maxLength={6}
                placeholder="mis. 2"
              />
            </label>
            <button
              type="button"
              onClick={() => void bandingkan()}
              disabled={busy}
            >
              Bandingkan
            </button>
          </div>
          {diff &&
            (diff.changes.length === 0 ? (
              <p role="status">Tidak ada perbedaan.</p>
            ) : (
              <ul className="diff">
                {diff.changes.map((perubahan, index) => (
                  <li
                    key={index}
                    className={
                      perubahan.kind === "added"
                        ? "diff-add"
                        : perubahan.kind === "removed"
                          ? "diff-del"
                          : "diff-mod"
                    }
                  >
                    <strong>{perubahan.field}</strong> — {perubahan.kind}
                  </li>
                ))}
              </ul>
            ))}
        </section>
      )}
    </>
  );
}
