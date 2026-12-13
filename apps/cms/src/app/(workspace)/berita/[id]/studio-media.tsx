"use client";

import type { ComponentType } from "react";

import {
  REFERENCE_LIMITS,
  type RevisionClassificationInput,
} from "@ibb/validation";
import {
  mediaKey,
  safeDisplayText,
  type StudioClassification,
  type StudioMediaRef,
} from "@/lib/studio-references";

/**
 * Lane F studio media/classification surface.
 *
 * Lane C's `MediaPicker` and Lane E's `TaxonomyPicker` are injected through the
 * prop types below (the page adapts them; this lane does not duplicate either
 * picker). The list/preview components here only render typed fields as plain
 * text and only load authorized preview URLs handed in by the picker — no
 * private original/quarantine URL ever reaches a DOM attribute.
 */

export interface StudioMediaSelection {
  media: StudioMediaRef;
  /**
   * Short-lived authorized preview URL supplied by the server/picker. Kept in
   * React state only; never written to local/session storage or the save
   * payload.
   */
  previewUrl?: string;
}

export interface MediaPickerProps {
  selected: readonly StudioMediaRef[];
  disabled: boolean;
  onSelect: (selection: StudioMediaSelection) => void;
  onRemove: (ref: StudioMediaRef) => void;
}

export interface TaxonomyPickerProps {
  value: StudioClassification;
  disabled: boolean;
  onChange: (value: RevisionClassificationInput) => void;
}

export type MediaPickerComponent = ComponentType<MediaPickerProps>;
export type TaxonomyPickerComponent = ComponentType<TaxonomyPickerProps>;

export interface MediaReferenceListProps {
  media: readonly StudioMediaRef[];
  previewUrls: Readonly<Record<string, string>>;
  disabled: boolean;
  replacingKey: string | null;
  onChange: (next: StudioMediaRef) => void;
  onRemove: (ref: StudioMediaRef) => void;
  onStartReplace: (ref: StudioMediaRef) => void;
  onCancelReplace: () => void;
}

/** Editable list of bound media references (no URLs, ids + metadata only). */
export function MediaReferenceList({
  media,
  previewUrls,
  disabled,
  replacingKey,
  onChange,
  onRemove,
  onStartReplace,
  onCancelReplace,
}: MediaReferenceListProps) {
  if (media.length === 0) {
    return (
      <p className="empty-state">
        Belum ada media terpilih. Pilih aset berstatus siap dari pustaka.
      </p>
    );
  }
  return (
    <ul className="reference-list">
      {media.map((ref) => {
        const key = mediaKey(ref);
        const previewUrl = previewUrls[key];
        const replacing = replacingKey === key;
        return (
          <li key={key} className="reference-item">
            <div className="reference-preview">
              {previewUrl ? (
                // Authorized processed preview only; no original/quarantine URL.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={previewUrl}
                  alt={safeDisplayText(ref.alt)}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="empty-state">
                  Pratinjau resmi belum tersedia.
                </span>
              )}
            </div>
            <div className="reference-meta">
              <p>
                <strong>{safeDisplayText(ref.alt) || "Tanpa alt"}</strong>
              </p>
              <p>
                <small>
                  Lisensi: {safeDisplayText(ref.license)} · Varian:{" "}
                  {ref.variant} · Versi: {ref.version} · Checksum:{" "}
                  {ref.checksum.slice(0, 12)}…
                </small>
              </p>
              <label>
                Alt (wajib)
                <input
                  value={ref.alt}
                  maxLength={REFERENCE_LIMITS.maxMediaAltLength}
                  disabled={disabled}
                  onChange={(event) =>
                    onChange({ ...ref, alt: event.target.value })
                  }
                />
              </label>
              <label>
                Kredit (wajib)
                <input
                  value={ref.credit}
                  maxLength={REFERENCE_LIMITS.maxMediaCreditLength}
                  disabled={disabled}
                  onChange={(event) =>
                    onChange({ ...ref, credit: event.target.value })
                  }
                />
              </label>
              <label>
                Keterangan
                <input
                  value={ref.caption ?? ""}
                  maxLength={REFERENCE_LIMITS.maxMediaCaptionLength}
                  disabled={disabled}
                  onChange={(event) =>
                    onChange({ ...ref, caption: event.target.value })
                  }
                />
              </label>
              <label>
                Catatan sumber
                <input
                  value={ref.sourceNote ?? ""}
                  maxLength={REFERENCE_LIMITS.maxMediaSourceNoteLength}
                  disabled={disabled}
                  onChange={(event) =>
                    onChange({ ...ref, sourceNote: event.target.value })
                  }
                />
              </label>
              <div className="row">
                <button
                  type="button"
                  className={replacing ? "selected" : undefined}
                  disabled={disabled}
                  onClick={() =>
                    replacing ? onCancelReplace() : onStartReplace(ref)
                  }
                >
                  {replacing ? "Batal ganti" : "Ganti"}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={disabled}
                  onClick={() => onRemove(ref)}
                >
                  Hapus
                </button>
              </div>
              {replacing && (
                <p role="status">
                  Pilih aset pengganti. Perubahan tersimpan sebagai revisi baru.
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export interface MediaGalleryProps {
  media: readonly StudioMediaRef[];
  previewUrls: Readonly<Record<string, string>>;
}

/** Shared safe preview for the protected preview tab. */
export function MediaGallery({ media, previewUrls }: MediaGalleryProps) {
  if (media.length === 0) return null;
  return (
    <section className="panel" aria-label="Media artikel">
      <h3>Media</h3>
      <ul className="reference-gallery">
        {media.map((ref) => {
          const previewUrl = previewUrls[mediaKey(ref)];
          return (
            <li key={mediaKey(ref)}>
              {previewUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={previewUrl}
                  alt={safeDisplayText(ref.alt)}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="empty-state">
                  Pratinjau resmi belum tersedia.
                </span>
              )}
              <p>{safeDisplayText(ref.caption ?? "")}</p>
              <p>
                <small>
                  {safeDisplayText(ref.credit)}
                  {ref.license ? ` · ${safeDisplayText(ref.license)}` : ""}
                  {ref.sourceNote
                    ? ` · ${safeDisplayText(ref.sourceNote)}`
                    : ""}
                </small>
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ClassificationSummary({
  taxonomy,
}: {
  taxonomy: StudioClassification;
}) {
  const primary = taxonomy.categories.filter((entry) => entry.isPrimary);
  const secondary = taxonomy.categories.filter((entry) => !entry.isPrimary);
  return (
    <dl className="reference-summary">
      <dt>Kategori utama</dt>
      <dd>{primary.length === 1 ? primary[0]!.termId : "Belum dipilih"}</dd>
      <dt>Kategori pendukung</dt>
      <dd>{secondary.length}</dd>
      <dt>Wilayah</dt>
      <dd>
        {taxonomy.regions.length > 0
          ? taxonomy.regions[0]!.termId
          : "Belum dipilih"}
      </dd>
      <dt>Tag</dt>
      <dd>{taxonomy.tags.length}</dd>
    </dl>
  );
}
