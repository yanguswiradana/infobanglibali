/**
 * Pustaka Media — layar utama MED-05, Jalur C.
 *
 * Data selalu dari layanan nyata Jalur A:
 *   GET /api/v1/media (+ finalize/arsip/pratinjau di bawahnya).
 * Cakupan dipaksa di server menurut tipe grant (org/desk/own/assigned);
 * UI hanya memilih saringan yang didukung skema (`limit/state/kind/
 * deskScopeKey`) dan menyaring milik sendiri di sisi klien bila perlu.
 * Bila backend menjawab 404 (seam belum terdaftar), seluruh aksi
 * dinonaktifkan dengan alasan eksplisit. Tidak ada data contoh, URL
 * publik, atau original yang belum disanitasi di peramban.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Role, ScopeType } from "@ibb/domain";
import {
  archiveMedia,
  createUploadIntent,
  fetchMediaPreview,
  finalizeUpload,
  formatBytes,
  formatDateTime,
  getMedia,
  listMedia,
  newIdempotencyKey,
  sha256HexOfFile,
  sniffUploadFormat,
  updateMediaMetadata,
  ApiError,
  describeMediaError,
  type MediaAsset,
  type MediaRetention,
} from "./api";
import {
  MEDIA_FIELD_LIMITS,
  MEDIA_KIND_LABEL,
  MEDIA_RETENTION_LABEL,
  MEDIA_SCOPE_LABEL,
  MEDIA_STATE_HINT,
  MEDIA_STATE_LABEL,
  MEDIA_STATES,
  buildAttribution,
  clampField,
  isRowEditable,
  mediaCapabilities,
  mediaScopesForRole,
  previewAvailability,
  validateUploadFile,
  type MediaKind,
  type MediaScope,
  type MediaState,
} from "./media-support";
import styles from "./media.module.css";

export interface MediaLibraryProps {
  role: Role;
  actorId: string;
  deskScopeKey: string;
  scopeType: ScopeType;
}

type BackendStatus = "probing" | "available" | "unavailable";
type ViewMode = "grid" | "list";

const STATE_TONE: Record<MediaState, "ok" | "wait" | "bad" | "mute"> = {
  pending: "wait",
  quarantined: "wait",
  scanning: "wait",
  processing: "wait",
  ready: "ok",
  rejected: "bad",
  failed: "bad",
  archived: "mute",
};

const ACCEPT_HINT =
  "JPG, PNG, WebP, atau GIF hingga 25 MB. SVG tidak diterima.";

const MIME_BY_FORMAT = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
} as const;

export function MediaLibrary({
  role,
  actorId,
  deskScopeKey,
  scopeType,
}: MediaLibraryProps) {
  const capabilities = mediaCapabilities(role);
  const scopes = mediaScopesForRole(role);
  const [backend, setBackend] = useState<BackendStatus>("probing");
  const [backendReason, setBackendReason] = useState<string | null>(null);

  const [scope, setScope] = useState<MediaScope>(scopes[0] ?? "own");
  const [stateFilter, setStateFilter] = useState<MediaState | "all">("all");
  const [kindFilter, setKindFilter] = useState<MediaKind | "all">("all");
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ViewMode>("grid");

  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{
    tone: "bad" | "wait";
    text: string;
  } | null>(null);
  const [assets, setAssets] = useState<MediaAsset[]>([]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MediaAsset | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [fileBytes, setFileBytes] = useState<Uint8Array | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [uploadFields, setUploadFields] = useState({
    license: "",
    credit: "",
    altText: "",
    caption: "",
    sourceNote: "",
  });
  const [progress, setProgress] = useState<number | null>(null);
  const [progressPhase, setProgressPhase] = useState<string | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [editFields, setEditFields] = useState({
    license: "",
    credit: "",
    altText: "",
    caption: "",
    sourceNote: "",
    retention: "standard" as MediaRetention,
  });
  const [editBusy, setEditBusy] = useState(false);
  const [editMessage, setEditMessage] = useState<string | null>(null);

  const [archiveReason, setArchiveReason] = useState("");
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);

  const uploadDialog = useRef<HTMLDialogElement>(null);
  const detailDialog = useRef<HTMLDialogElement>(null);
  const previewRevoke = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (uploadOpen && uploadDialog.current && !uploadDialog.current.open) {
      uploadDialog.current.showModal();
    }
  }, [uploadOpen]);

  useEffect(() => {
    if (selectedId && detailDialog.current && !detailDialog.current.open) {
      detailDialog.current.showModal();
    }
  }, [selectedId]);

  /** Parameter daftar yang didukung skema strict Jalur A. */
  const deskParam =
    scope === "desk" && (role === "admin" || scopeType === "desk")
      ? deskScopeKey
      : null;

  const reload = useCallback(async () => {
    setLoading(true);
    setNotice(null);
    try {
      const data = await listMedia({
        state: stateFilter,
        kind: kindFilter,
        deskScopeKey: deskParam,
        limit: 50,
      });
      setAssets(data);
      setBackend("available");
      setBackendReason(null);
    } catch (error) {
      if (error instanceof ApiError && error.code === "BACKEND_UNAVAILABLE") {
        setBackend("unavailable");
        setBackendReason(error.message);
        setAssets([]);
      } else {
        setNotice({ tone: "bad", text: describeMediaError(error).message });
      }
    } finally {
      setLoading(false);
    }
  }, [stateFilter, kindFilter, deskParam]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void reload();
    }, 300);
    return () => clearTimeout(timer);
  }, [reload]);

  useEffect(() => {
    return () => {
      previewRevoke.current?.();
    };
  }, []);

  /** Saringan sisi klien: cakupan milik sendiri + pencarian teks. */
  const visible = assets.filter((asset) => {
    if (scope === "own" && asset.ownerUserId !== actorId) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [asset.caption, asset.credit, asset.license, asset.altText]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  function markUnavailable(error: unknown): boolean {
    if (error instanceof ApiError && error.code === "BACKEND_UNAVAILABLE") {
      setBackend("unavailable");
      setBackendReason(error.message);
      return true;
    }
    return false;
  }

  function closePreview() {
    previewRevoke.current?.();
    previewRevoke.current = null;
    setPreviewUrl(null);
  }

  async function openDetail(asset: MediaAsset) {
    setSelectedId(asset.id);
    setDetail(asset);
    setDetailLoading(true);
    setEditMessage(null);
    setArchiveError(null);
    setConfirmArchive(false);
    setArchiveReason("");
    setPreviewError(null);
    closePreview();
    setEditFields({
      license: asset.license ?? "",
      credit: asset.credit ?? "",
      altText: asset.altText ?? "",
      caption: asset.caption ?? "",
      sourceNote: asset.sourceNote ?? "",
      retention: asset.retention ?? "standard",
    });
    try {
      const fresh = await getMedia(asset.id);
      setDetail(fresh);
      setEditFields({
        license: fresh.license ?? "",
        credit: fresh.credit ?? "",
        altText: fresh.altText ?? "",
        caption: fresh.caption ?? "",
        sourceNote: fresh.sourceNote ?? "",
        retention: fresh.retention ?? "standard",
      });
    } catch (error) {
      if (!markUnavailable(error)) {
        setEditMessage(describeMediaError(error).message);
      }
    } finally {
      setDetailLoading(false);
    }
  }

  function closeDetail() {
    detailDialog.current?.close();
    setSelectedId(null);
    setDetail(null);
    closePreview();
  }

  function openUpload() {
    setFile(null);
    setFileBytes(null);
    setFileError(null);
    setUploadFields({
      license: "",
      credit: "",
      altText: "",
      caption: "",
      sourceNote: "",
    });
    setProgress(null);
    setProgressPhase(null);
    setUploadError(null);
    setUploadOpen(true);
  }

  function closeUpload() {
    uploadDialog.current?.close();
    setUploadOpen(false);
    setProgress(null);
    setProgressPhase(null);
    setUploadBusy(false);
  }

  async function onPickFile(candidate: File | null) {
    setFileError(null);
    setUploadError(null);
    setFile(null);
    setFileBytes(null);
    if (!candidate) return;
    const check = validateUploadFile({
      name: candidate.name,
      size: candidate.size,
      type: candidate.type,
    });
    if (!check.ok) {
      setFileError(check.reason);
      return;
    }
    const bytes = new Uint8Array(await candidate.arrayBuffer());
    const sniffed = sniffUploadFormat(bytes);
    if (!sniffed) {
      setFileError(
        "Isi berkas tidak cocok dengan gambar yang didukung. Gunakan JPG, PNG, WebP, atau GIF.",
      );
      return;
    }
    setFile(candidate);
    setFileBytes(bytes);
  }

  /**
   * Alur unggah nyata Jalur A: niat (JSON) → PUT bita ke URL presigned
   * karantina (progres kabel) → finalisasi (Idempotency-Key) → PATCH
   * metadata/hak. Berkas tidak pernah dirender sebelum lolos pindai.
   */
  async function submitUpload() {
    if (!file || !fileBytes || uploadBusy) return;
    setUploadBusy(true);
    setUploadError(null);
    setProgress(0);
    try {
      const format = sniffUploadFormat(fileBytes);
      if (!format) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Format berkas tidak didukung.",
        );
      }
      const checksum = await sha256HexOfFile(file);
      setProgressPhase("Meminta izin unggah…");
      const intent = await createUploadIntent({
        expectedBytes: file.size,
        expectedFormat: format,
        expectedChecksum: checksum,
        kind: "image",
        ...(role === "admin" && scopeType === "desk" ? { deskScopeKey } : {}),
      });

      setProgressPhase("Mengunggah berkas ke karantina…");
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(intent.uploadMethod || "PUT", intent.uploadUrl);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable && event.total > 0) {
            setProgress(Math.round((event.loaded / event.total) * 100));
          } else {
            setProgress(null);
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve();
          else
            reject(
              new ApiError(
                xhr.status,
                "UPLOAD_FAILED",
                "Berkas gagal diunggah ke karantina.",
              ),
            );
        };
        xhr.onerror = () =>
          reject(
            new ApiError(
              0,
              "BACKEND_UNAVAILABLE",
              "Tujuan unggah tidak dapat dihubungi.",
            ),
          );
        xhr.setRequestHeader("Content-Type", MIME_BY_FORMAT[format]);
        xhr.send(file);
      });

      setProgress(100);
      setProgressPhase("Menyelesaikan dan memindai…");
      const finalized = await finalizeUpload(
        intent.id,
        newIdempotencyKey("ui-media-final"),
      );

      const metadata = {
        license: clampField(
          uploadFields.license.trim(),
          MEDIA_FIELD_LIMITS.license,
        ),
        credit: clampField(
          uploadFields.credit.trim(),
          MEDIA_FIELD_LIMITS.credit,
        ),
        altText: clampField(
          uploadFields.altText.trim(),
          MEDIA_FIELD_LIMITS.altText,
        ),
        caption: clampField(
          uploadFields.caption.trim(),
          MEDIA_FIELD_LIMITS.caption,
        ),
        sourceNote: clampField(
          uploadFields.sourceNote.trim(),
          MEDIA_FIELD_LIMITS.sourceNote,
        ),
      };
      const patched =
        metadata.license ||
        metadata.credit ||
        metadata.altText ||
        metadata.caption ||
        metadata.sourceNote
          ? await updateMediaMetadata(
              finalized.asset.id,
              finalized.asset.version,
              metadata,
            )
          : finalized.asset;

      closeUpload();
      setAssets((prev) => [
        patched,
        ...prev.filter((item) => item.id !== patched.id),
      ]);
      void openDetail(patched);
    } catch (error) {
      if (!markUnavailable(error)) {
        setUploadError(describeMediaError(error).message);
      } else {
        setUploadError(backendReason ?? "Layanan media belum tersedia.");
      }
      setProgress(null);
      setProgressPhase(null);
    } finally {
      setUploadBusy(false);
    }
  }

  async function submitEdit() {
    if (!detail || editBusy) return;
    setEditBusy(true);
    setEditMessage(null);
    try {
      const updated = await updateMediaMetadata(detail.id, detail.version, {
        license: clampField(
          editFields.license.trim(),
          MEDIA_FIELD_LIMITS.license,
        ),
        credit: clampField(editFields.credit.trim(), MEDIA_FIELD_LIMITS.credit),
        altText: clampField(
          editFields.altText.trim(),
          MEDIA_FIELD_LIMITS.altText,
        ),
        caption: clampField(
          editFields.caption.trim(),
          MEDIA_FIELD_LIMITS.caption,
        ),
        sourceNote: clampField(
          editFields.sourceNote.trim(),
          MEDIA_FIELD_LIMITS.sourceNote,
        ),
        retention: editFields.retention,
      });
      setDetail(updated);
      setAssets((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setEditMessage("Metadata dan hak berhasil disimpan.");
    } catch (error) {
      if (!markUnavailable(error)) {
        setEditMessage(describeMediaError(error).message);
      }
    } finally {
      setEditBusy(false);
    }
  }

  async function submitArchive() {
    if (!detail || archiveBusy) return;
    setArchiveBusy(true);
    setArchiveError(null);
    try {
      const archived = await archiveMedia(
        detail.id,
        detail.version,
        archiveReason.trim().slice(0, MEDIA_FIELD_LIMITS.archiveReason),
      );
      setDetail(archived);
      setAssets((prev) =>
        prev.map((item) => (item.id === archived.id ? archived : item)),
      );
      setConfirmArchive(false);
      setArchiveReason("");
    } catch (error) {
      if (!markUnavailable(error)) {
        setArchiveError(describeMediaError(error).message);
      }
    } finally {
      setArchiveBusy(false);
    }
  }

  async function loadPreview() {
    if (!detail || previewBusy) return;
    const availability = previewAvailability(detail.state);
    if (!availability.allowed) {
      setPreviewError(availability.reason);
      return;
    }
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      closePreview();
      const { objectUrl, revoke } = await fetchMediaPreview(detail.id);
      previewRevoke.current = revoke;
      setPreviewUrl(objectUrl);
    } catch (error) {
      if (!markUnavailable(error)) {
        setPreviewError(describeMediaError(error).message);
      }
    } finally {
      setPreviewBusy(false);
    }
  }

  async function copyAttribution() {
    if (!detail) return;
    const text = buildAttribution({
      credit: detail.credit,
      license: detail.license,
      caption: detail.caption,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage("Atribusi disalin. Tempelkan tanpa mengubah kredit.");
    } catch {
      setCopyMessage(`Salin manual: ${text}`);
    }
  }

  const uploadDisabledReason = capabilities.readOnly
    ? "Peran Owner hanya-baca; unggah dinonaktifkan."
    : backend === "unavailable"
      ? (backendReason ?? "Layanan media belum tersedia.")
      : !capabilities.canUpload
        ? "Peran Anda tidak memegang izin unggah."
        : null;

  return (
    <>
      <p>
        <a href="/">Beranda</a> / Media
      </p>
      <h1>Pustaka media</h1>

      {capabilities.readOnly && (
        <div className={styles.notice} role="note">
          <strong>Mode hanya-baca.</strong> Peran Owner meninjau daftar dan
          pratinjau resmi, tetapi tidak dapat mengunggah, menyunting, atau
          mengarsipkan.
        </div>
      )}

      {backend === "unavailable" && (
        <div className={styles.notice} data-tone="wait" role="status">
          <strong>Layanan media belum tersedia.</strong>{" "}
          {backendReason ?? "Rute backend belum aktif."} Daftar, unggah,
          pratinjau, dan penyuntingan dinonaktifkan hingga jalur backend (A/B)
          mendarat. Tidak ada data contoh yang ditampilkan.
        </div>
      )}

      {notice && (
        <div className={styles.notice} data-tone={notice.tone} role="alert">
          {notice.text}
        </div>
      )}

      <div
        className={styles.toolbar}
        role="search"
        aria-label="Cari dan saring media"
      >
        <label>
          Cakupan
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value as MediaScope)}
            aria-label="Cakupan media"
          >
            {scopes.map((entry) => (
              <option key={entry} value={entry}>
                {MEDIA_SCOPE_LABEL[entry]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select
            value={stateFilter}
            onChange={(event) =>
              setStateFilter(event.target.value as MediaState | "all")
            }
            aria-label="Saring status"
          >
            <option value="all">Semua status</option>
            {MEDIA_STATES.map((entry) => (
              <option key={entry} value={entry}>
                {MEDIA_STATE_LABEL[entry]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Jenis
          <select
            value={kindFilter}
            onChange={(event) =>
              setKindFilter(event.target.value as MediaKind | "all")
            }
            aria-label="Saring jenis"
          >
            <option value="all">Semua jenis</option>
            <option value="image">{MEDIA_KIND_LABEL.image}</option>
          </select>
        </label>
        <label>
          Pencarian
          <input
            type="search"
            value={query}
            maxLength={120}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Judul, kredit, atau lisensi"
            aria-label="Pencarian media"
          />
        </label>
        <div className={styles.viewToggle} role="group" aria-label="Tampilan">
          <button
            type="button"
            aria-pressed={view === "grid"}
            onClick={() => setView("grid")}
          >
            Galeri
          </button>
          <button
            type="button"
            aria-pressed={view === "list"}
            onClick={() => setView("list")}
          >
            Daftar
          </button>
        </div>
        <div className={styles.viewToggle}>
          <button
            type="button"
            onClick={openUpload}
            disabled={Boolean(uploadDisabledReason)}
            title={uploadDisabledReason ?? "Unggah berkas baru"}
          >
            Unggah media
          </button>
        </div>
      </div>
      {role === "staff" && scope === "assigned" && (
        <p className={styles.meta} role="note">
          Cakupan “Ditugaskan” memakai filter pemilik yang sama di server hingga
          backend menambah tautan penugasan media.
        </p>
      )}
      {uploadDisabledReason && capabilities.canUpload && (
        <p className={styles.inlineReason} role="status">
          {uploadDisabledReason}
        </p>
      )}

      {loading || backend === "probing" ? (
        <section className="panel" aria-label="Memuat">
          <p role="status">Memuat pustaka media…</p>
        </section>
      ) : backend === "unavailable" ? (
        <section className="panel" aria-label="Tidak tersedia">
          <h2>Belum dapat memuat media</h2>
          <p>
            Backend media (jalur A/B) belum mendarat sehingga daftar masih
            kosong. Coba lagi setelah rute <code>/api/v1/media</code> tersedia.
          </p>
          <button type="button" onClick={() => void reload()}>
            Muat ulang
          </button>
        </section>
      ) : visible.length === 0 ? (
        <section className="panel" aria-label="Kosong">
          <h2>Belum ada media</h2>
          <p>
            Tidak ada berkas pada cakupan dan saringan ini. Saringan saat ini:{" "}
            {MEDIA_SCOPE_LABEL[scope]} ·{" "}
            {stateFilter === "all"
              ? "semua status"
              : MEDIA_STATE_LABEL[stateFilter]}{" "}
            ·{" "}
            {kindFilter === "all"
              ? "semua jenis"
              : MEDIA_KIND_LABEL[kindFilter]}
            {query.trim() ? ` · “${query.trim().slice(0, 120)}”` : ""}.
          </p>
        </section>
      ) : (
        <>
          <p className={styles.meta} role="status">
            Menampilkan {visible.length} berkas · {MEDIA_SCOPE_LABEL[scope]}
            {scope === "desk" && deskParam ? ` · ${deskParam}` : ""} · pencarian
            menyaring hasil yang dimuat
          </p>
          <ul className={view === "grid" ? styles.grid : styles.list}>
            {visible.map((asset) => {
              const row = isRowEditable(role, actorId, asset);
              const editable =
                capabilities.canEdit && row.editable && backend === "available";
              return (
                <li key={asset.id} className={styles.card}>
                  <h3>{asset.caption?.trim() || "(Tanpa judul)"}</h3>
                  <span
                    className={styles.chip}
                    data-tone={STATE_TONE[asset.state]}
                  >
                    {MEDIA_STATE_LABEL[asset.state]}
                  </span>
                  <p className={styles.meta}>{MEDIA_STATE_HINT[asset.state]}</p>
                  <p className={styles.meta}>
                    {formatBytes(asset.byteSize)} ·{" "}
                    {asset.width && asset.height
                      ? `${asset.width}×${asset.height} px · `
                      : ""}
                    {buildAttribution(asset)}
                    {!asset.rightsComplete && " · hak belum lengkap"} ·{" "}
                    <time dateTime={asset.updatedAt}>
                      {formatDateTime(asset.updatedAt)}
                    </time>
                  </p>
                  {asset.referenced && (
                    <p className={styles.meta}>Dipakai oleh revisi naskah.</p>
                  )}
                  <div className={styles.actions}>
                    <button
                      type="button"
                      onClick={() => void openDetail(asset)}
                    >
                      {editable ? "Buka dan kelola" : "Lihat detail"}
                    </button>
                  </div>
                  {!editable && capabilities.canEdit && row.reason && (
                    <small className={styles.inlineReason}>{row.reason}</small>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {uploadOpen && (
        <dialog
          ref={uploadDialog}
          aria-labelledby="unggah-judul"
          onClose={closeUpload}
          onClick={(event) => {
            if (event.target === event.currentTarget) closeUpload();
          }}
        >
          <h2 id="unggah-judul">Unggah media</h2>
          {uploadDisabledReason ? (
            <p role="status">{uploadDisabledReason}</p>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submitUpload();
              }}
            >
              <label>
                Berkas gambar
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  onChange={(event) =>
                    void onPickFile(event.target.files?.[0] ?? null)
                  }
                  aria-describedby="unggah-bantuan"
                  required
                />
              </label>
              <small id="unggah-bantuan">{ACCEPT_HINT}</small>
              {fileError && <p role="alert">{fileError}</p>}
              {file && (
                <p role="status">
                  Dipilih: {file.name} · {formatBytes(file.size)}
                </p>
              )}
              <label>
                Lisensi
                <input
                  value={uploadFields.license}
                  maxLength={MEDIA_FIELD_LIMITS.license}
                  onChange={(event) =>
                    setUploadFields((prev) => ({
                      ...prev,
                      license: event.target.value,
                    }))
                  }
                  placeholder="mis. CC-BY 4.0"
                />
              </label>
              <label>
                Kredit
                <input
                  value={uploadFields.credit}
                  maxLength={MEDIA_FIELD_LIMITS.credit}
                  onChange={(event) =>
                    setUploadFields((prev) => ({
                      ...prev,
                      credit: event.target.value,
                    }))
                  }
                  placeholder="Nama fotografer/sumber"
                  required
                />
              </label>
              <label>
                Teks alt
                <input
                  value={uploadFields.altText}
                  maxLength={MEDIA_FIELD_LIMITS.altText}
                  onChange={(event) =>
                    setUploadFields((prev) => ({
                      ...prev,
                      altText: event.target.value,
                    }))
                  }
                  placeholder="Deskripsi untuk pembaca layar"
                  required
                />
              </label>
              <label>
                Keterangan
                <input
                  value={uploadFields.caption}
                  maxLength={MEDIA_FIELD_LIMITS.caption}
                  onChange={(event) =>
                    setUploadFields((prev) => ({
                      ...prev,
                      caption: event.target.value,
                    }))
                  }
                />
              </label>
              <label>
                Catatan sumber
                <input
                  value={uploadFields.sourceNote}
                  maxLength={MEDIA_FIELD_LIMITS.sourceNote}
                  onChange={(event) =>
                    setUploadFields((prev) => ({
                      ...prev,
                      sourceNote: event.target.value,
                    }))
                  }
                />
              </label>
              {progress !== null && (
                <div
                  className={styles.progress}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress}
                  aria-label="Kemajuan unggah"
                >
                  <div style={{ width: `${progress}%` }} />
                </div>
              )}
              {progressPhase && <p role="status">{progressPhase}</p>}
              {uploadBusy && progress === null && !progressPhase && (
                <p role="status">Mengunggah…</p>
              )}
              {uploadError && <p role="alert">{uploadError}</p>}
              <div className="row">
                <button type="submit" disabled={!file || uploadBusy}>
                  {uploadBusy ? "Mengunggah…" : "Kirim ke karantina"}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={closeUpload}
                >
                  Batal
                </button>
              </div>
            </form>
          )}
          {!uploadDisabledReason && (
            <button type="button" className="secondary" onClick={closeUpload}>
              Tutup
            </button>
          )}
        </dialog>
      )}

      {selectedId && detail && (
        <dialog
          ref={detailDialog}
          aria-labelledby="media-detail-judul"
          onClose={closeDetail}
          onClick={(event) => {
            if (event.target === event.currentTarget) closeDetail();
          }}
        >
          <h2 id="media-detail-judul">
            {detail.caption?.trim() || "(Tanpa judul)"}
          </h2>
          {detailLoading && <p role="status">Memuat detail terbaru…</p>}
          <span className={styles.chip} data-tone={STATE_TONE[detail.state]}>
            {MEDIA_STATE_LABEL[detail.state]}
          </span>
          <p>{MEDIA_STATE_HINT[detail.state]}</p>
          <p className={styles.meta}>
            {formatBytes(detail.byteSize)} · {detail.mimeType} ·{" "}
            {detail.width && detail.height
              ? `${detail.width}×${detail.height} px · `
              : ""}
            versi {detail.version} ·{" "}
            {MEDIA_RETENTION_LABEL[detail.retention] ?? detail.retention} ·{" "}
            {detail.rightsComplete ? "hak lengkap" : "hak belum lengkap"} ·{" "}
            {detail.referenced ? "dipakai revisi" : "belum dipakai"} ·
            diperbarui{" "}
            <time dateTime={detail.updatedAt}>
              {formatDateTime(detail.updatedAt)}
            </time>
          </p>

          <section aria-label="Pratinjau resmi">
            <h3>Pratinjau resmi</h3>
            {(() => {
              const availability = previewAvailability(detail.state);
              if (!availability.allowed) {
                return <p role="status">{availability.reason}</p>;
              }
              return (
                <>
                  <p>
                    <button
                      type="button"
                      onClick={() => void loadPreview()}
                      disabled={previewBusy}
                    >
                      {previewBusy ? "Memuat…" : "Tampilkan pratinjau aman"}
                    </button>
                  </p>
                  <p className={styles.meta}>
                    Diambil memakai sesi Anda (tanpa simpan). Tidak ada URL
                    publik; original tidak pernah ditampilkan.
                  </p>
                  {previewError && <p role="alert">{previewError}</p>}
                  {previewUrl && (
                    <>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={previewUrl}
                        alt={
                          detail.altText?.trim() ||
                          detail.caption?.trim() ||
                          "Pratinjau media"
                        }
                        className={styles.preview}
                      />
                      <p>
                        <button
                          type="button"
                          className="secondary"
                          onClick={closePreview}
                        >
                          Sembunyikan pratinjau
                        </button>
                      </p>
                    </>
                  )}
                </>
              );
            })()}
          </section>

          <section aria-label="Atribusi">
            <h3>Atribusi siap salin</h3>
            <p className={styles.meta}>{buildAttribution(detail)}</p>
            <p>
              <button type="button" onClick={() => void copyAttribution()}>
                Salin atribusi
              </button>
            </p>
            {copyMessage && <p role="status">{copyMessage}</p>}
          </section>

          <section aria-label="Metadata dan hak">
            <h3>Metadata dan hak</h3>
            {(() => {
              const row = isRowEditable(role, actorId, detail);
              const editable =
                capabilities.canEdit && row.editable && backend === "available";
              if (!editable) {
                return (
                  <p role="status">
                    {capabilities.readOnly
                      ? "Peran Owner hanya-baca; penyuntingan dinonaktifkan."
                      : backend === "unavailable"
                        ? (backendReason ?? "Layanan belum tersedia.")
                        : (row.reason ?? "Penyuntingan dinonaktifkan.")}
                  </p>
                );
              }
              return (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitEdit();
                  }}
                >
                  <label>
                    Lisensi
                    <input
                      value={editFields.license}
                      maxLength={MEDIA_FIELD_LIMITS.license}
                      onChange={(event) =>
                        setEditFields((prev) => ({
                          ...prev,
                          license: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Kredit
                    <input
                      value={editFields.credit}
                      maxLength={MEDIA_FIELD_LIMITS.credit}
                      onChange={(event) =>
                        setEditFields((prev) => ({
                          ...prev,
                          credit: event.target.value,
                        }))
                      }
                      required
                    />
                  </label>
                  <label>
                    Teks alt
                    <input
                      value={editFields.altText}
                      maxLength={MEDIA_FIELD_LIMITS.altText}
                      onChange={(event) =>
                        setEditFields((prev) => ({
                          ...prev,
                          altText: event.target.value,
                        }))
                      }
                      required
                    />
                  </label>
                  <label>
                    Keterangan
                    <input
                      value={editFields.caption}
                      maxLength={MEDIA_FIELD_LIMITS.caption}
                      onChange={(event) =>
                        setEditFields((prev) => ({
                          ...prev,
                          caption: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Catatan sumber
                    <input
                      value={editFields.sourceNote}
                      maxLength={MEDIA_FIELD_LIMITS.sourceNote}
                      onChange={(event) =>
                        setEditFields((prev) => ({
                          ...prev,
                          sourceNote: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Retensi
                    <select
                      value={editFields.retention}
                      onChange={(event) =>
                        setEditFields((prev) => ({
                          ...prev,
                          retention: event.target.value as MediaRetention,
                        }))
                      }
                    >
                      <option value="standard">
                        {MEDIA_RETENTION_LABEL.standard}
                      </option>
                      <option value="long">{MEDIA_RETENTION_LABEL.long}</option>
                      <option value="legal_hold">
                        {MEDIA_RETENTION_LABEL.legal_hold}
                      </option>
                    </select>
                  </label>
                  {editMessage && <p role="status">{editMessage}</p>}
                  <div className="row">
                    <button type="submit" disabled={editBusy}>
                      {editBusy
                        ? "Menyimpan…"
                        : `Simpan (versi ${detail.version})`}
                    </button>
                  </div>
                </form>
              );
            })()}
          </section>

          <section aria-label="Arsip">
            <h3>Arsip sesuai kebijakan</h3>
            {!capabilities.canArchive ? (
              <p role="status">
                {role === "staff"
                  ? "Staf tidak memegang izin arsip media."
                  : "Peran Owner hanya-baca; arsip dinonaktifkan."}
              </p>
            ) : detail.state === "archived" ? (
              <p role="status">Berkas ini sudah diarsipkan.</p>
            ) : !confirmArchive ? (
              <p>
                <button type="button" onClick={() => setConfirmArchive(true)}>
                  Arsipkan berkas
                </button>
              </p>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitArchive();
                }}
              >
                <p>
                  Arsip menyembunyikan berkas dari pemilih naskah dan mencabut
                  pratinjau privatnya.
                </p>
                {detail.referenced && (
                  <p role="note">
                    <strong>Perhatian dependensi:</strong> berkas ini masih
                    dipakai oleh revisi naskah. Pengarsipan tetap diizinkan,
                    tetapi penerbitan naskah terkait akan menilai ulang
                    kelayakan medianya.
                  </p>
                )}
                <label>
                  Alasan arsip
                  <input
                    value={archiveReason}
                    maxLength={MEDIA_FIELD_LIMITS.archiveReason}
                    onChange={(event) => setArchiveReason(event.target.value)}
                    placeholder="mis. Diganti foto upacara terbaru"
                  />
                </label>
                {archiveError && <p role="alert">{archiveError}</p>}
                <div className="row">
                  <button type="submit" disabled={archiveBusy}>
                    {archiveBusy ? "Mengarsipkan…" : "Ya, arsipkan"}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setConfirmArchive(false);
                      setArchiveError(null);
                    }}
                  >
                    Batal
                  </button>
                </div>
              </form>
            )}
          </section>

          <button type="button" className="secondary" onClick={closeDetail}>
            Tutup detail
          </button>
        </dialog>
      )}
    </>
  );
}
