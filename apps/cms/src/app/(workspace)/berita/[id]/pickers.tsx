"use client";

/**
 * Batch 2 orchestrator wiring — adapter picker untuk Lane F.
 *
 * `StudioMediaPickerAdapter` membungkus presentational `MediaPicker` milik
 * Lane C dengan data layanan nyata: daftar aset siap + varian `processed`
 * terbaru + pratinjau resmi. `StudioTaxonomyPickerAdapter` membungkus
 * `TaxonomyPicker` Lane E dengan daftar istilah nyata.
 * Tidak ada data contoh; semua dari API same-origin.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  describeMediaError,
  fetchMediaPreview,
  listMedia,
  type MediaAsset,
} from "@/app/(workspace)/media/api";
import { MediaPicker } from "@/app/(workspace)/media/media-picker";
import { TaxonomyPicker, type PickerOption } from "@/components/TaxonomyPicker";
import { listTerms, type Term } from "@/lib/taxonomy-api";
import type {
  MediaPickerComponent,
  MediaPickerProps,
  TaxonomyPickerComponent,
  TaxonomyPickerProps,
} from "./studio-media";

interface VariantInfo {
  id: string;
  assetId: string;
  assetVersion: number;
  variant: string;
  checksum: string | null;
  state: string;
}

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin" });
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status}`);
  }
  const payload = (await response.json()) as { data: T };
  return payload.data;
}

export const StudioMediaPickerAdapter: MediaPickerComponent = function Adapter({
  selected,
  disabled,
  onSelect,
  onRemove,
}: MediaPickerProps) {
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [deniedReason, setDeniedReason] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const revokers = useRef<Array<() => void>>([]);

  useEffect(
    () => () => {
      for (const revoke of revokers.current) {
        try {
          revoke();
        } catch {
          /* abaikan */
        }
      }
      revokers.current = [];
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listMedia({ state: "ready", kind: "all", limit: 50 })
      .then((items) => {
        if (cancelled) return;
        setAssets(items);
        setDeniedReason(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setDeniedReason(describeMediaError(error).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedIds = selected.map((ref) => ref.asset);
  const filtered = query
    ? assets.filter((asset) =>
        `${asset.credit} ${asset.altText} ${asset.caption}`
          .toLowerCase()
          .includes(query.toLowerCase()),
      )
    : assets;

  const handleToggle = useCallback(
    async (id: string) => {
      const existing = selected.find((ref) => ref.asset === id);
      if (existing) {
        onRemove(existing);
        return;
      }
      const asset = assets.find((item) => item.id === id);
      if (!asset || disabled || busyId) return;
      setBusyId(id);
      try {
        const variants = await fetchJson<VariantInfo[]>(
          `/api/v1/media/${id}/variants`,
        );
        const processed = variants
          .filter(
            (variant) =>
              variant.variant === "processed" &&
              variant.state === "ready" &&
              variant.checksum,
          )
          .sort((a, b) => b.assetVersion - a.assetVersion)[0];
        if (!processed?.checksum) {
          setDeniedReason("Aset belum memiliki varian processed yang siap.");
          return;
        }
        let previewUrl: string | undefined;
        try {
          const preview = await fetchMediaPreview(id);
          previewUrl = preview.objectUrl;
          revokers.current.push(preview.revoke);
        } catch {
          previewUrl = undefined;
        }
        onSelect({
          media: {
            asset: asset.id,
            version: asset.version,
            variant: processed.id,
            checksum: processed.checksum,
            license: asset.license,
            credit: asset.credit,
            alt: asset.altText,
            caption: asset.caption,
            sourceNote: asset.sourceNote,
          },
          ...(previewUrl !== undefined ? { previewUrl } : {}),
        });
      } catch {
        setDeniedReason("Gagal memuat varian aset.");
      } finally {
        setBusyId(null);
      }
    },
    [assets, disabled, busyId, onSelect, onRemove, selected],
  );

  return (
    <MediaPicker
      items={filtered.map((asset) => ({
        id: asset.id,
        caption: asset.caption || null,
        credit: asset.credit || null,
        license: asset.license || null,
        altText: asset.altText || null,
        width: asset.width,
        height: asset.height,
        attribution: `${asset.credit} · ${asset.license}`,
        disabledReason:
          asset.rightsComplete === false
            ? "Hak cipta/lisensi/atribusi belum lengkap."
            : null,
      }))}
      selectedIds={selectedIds}
      onToggle={(id) => void handleToggle(id)}
      query={query}
      onQueryChange={setQuery}
      loading={loading}
      deniedReason={deniedReason}
      unavailableReason={busyId ? "Memuat varian…" : null}
    />
  );
};

interface TaxonomyOption extends PickerOption {
  version: number;
}

export const StudioTaxonomyPickerAdapter: TaxonomyPickerComponent =
  function Adapter({ value, disabled, onChange }: TaxonomyPickerProps) {
    const [categories, setCategories] = useState<TaxonomyOption[]>([]);
    const [regions, setRegions] = useState<TaxonomyOption[]>([]);
    const [tags, setTags] = useState<TaxonomyOption[]>([]);
    const [deniedReason, setDeniedReason] = useState<string | null>(null);

    useEffect(() => {
      let cancelled = false;
      Promise.all([
        listTerms("category"),
        listTerms("region"),
        listTerms("tag"),
      ])
        .then(([cats, regs, tagList]) => {
          if (cancelled) return;
          const toOption = (term: Term): TaxonomyOption => ({
            id: term.id,
            label: term.name,
            version: term.version,
          });
          setCategories(cats.filter((t) => t.state === "active").map(toOption));
          setRegions(regs.filter((t) => t.state === "active").map(toOption));
          setTags(tagList.filter((t) => t.state === "active").map(toOption));
          setDeniedReason(null);
        })
        .catch(() => {
          if (!cancelled)
            setDeniedReason("Taksonomi tidak dapat dimuat untuk peran ini.");
        });
      return () => {
        cancelled = true;
      };
    }, []);

    return (
      <TaxonomyPicker
        categories={categories}
        regions={regions}
        tags={tags}
        value={{
          primaryCategoryId:
            value.categories.find((entry) => entry.isPrimary)?.termId ?? null,
          secondaryCategoryIds: value.categories
            .filter((entry) => !entry.isPrimary)
            .map((entry) => entry.termId),
          primaryRegionId:
            value.regions.find((entry) => entry.isPrimary)?.termId ?? null,
          tagIds: value.tags,
        }}
        onChange={(next) => {
          onChange({
            categories: [
              ...(next.primaryCategoryId
                ? [{ termId: next.primaryCategoryId, isPrimary: true }]
                : []),
              ...next.secondaryCategoryIds.map((termId) => ({
                termId,
                isPrimary: false as const,
              })),
            ],
            regions: next.primaryRegionId
              ? [{ termId: next.primaryRegionId, isPrimary: true }]
              : [],
            tags: next.tagIds,
          });
        }}
        disabled={disabled}
        disabledReason={deniedReason}
      />
    );
  };
