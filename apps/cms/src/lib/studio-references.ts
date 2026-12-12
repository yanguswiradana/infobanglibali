import {
  REFERENCE_LIMITS,
  isSafePlainText,
  type MediaReferenceInput,
  type RevisionClassificationInput,
} from "@ibb/validation";

export interface DiffChange {
  field: string;
  kind: "added" | "removed" | "modified";
  before?: unknown;
  after?: unknown;
}

/**
 * Batch 2 / Lane F — studio reference helpers.
 *
 * Client-safe pure functions shared by the editor, preview and diff paths.
 * They never fetch, never read browser storage and never emit HTML: a selected
 * media reference contains ids + plain-text metadata only, and authorized
 * preview URLs stay in React state for the lifetime of the page.
 */

export type StudioMediaRef = MediaReferenceInput;

export type StudioClassification = RevisionClassificationInput;

export interface StudioReferences {
  media: StudioMediaRef[];
  taxonomy: StudioClassification;
}

export const EMPTY_CLASSIFICATION: StudioClassification = {
  categories: [],
  regions: [],
  tags: [],
};

export const EMPTY_REFERENCES: StudioReferences = {
  media: [],
  taxonomy: EMPTY_CLASSIFICATION,
};

export interface StudioReferencesInput {
  media?: readonly StudioMediaRef[];
  taxonomy?: StudioClassification;
}

export function normalizeReferences(
  input: StudioReferencesInput | null | undefined,
): StudioReferences {
  return {
    media: [...(input?.media ?? [])],
    taxonomy: {
      categories: [...(input?.taxonomy?.categories ?? [])],
      regions: [...(input?.taxonomy?.regions ?? [])],
      tags: [...(input?.taxonomy?.tags ?? [])],
    },
  };
}

export function mediaKey(
  ref: Pick<StudioMediaRef, "asset" | "variant">,
): string {
  return `${ref.asset}:${ref.variant}`;
}

/** Strip client-only fields and produce the exact wire schema. */
export function toMediaPayload(ref: StudioMediaRef): MediaReferenceInput {
  return {
    asset: ref.asset,
    version: ref.version,
    variant: ref.variant,
    checksum: ref.checksum,
    license: ref.license,
    credit: ref.credit,
    alt: ref.alt,
    caption: ref.caption ?? "",
    sourceNote: ref.sourceNote ?? "",
  };
}

export function toReferencesPayload(references: StudioReferences): {
  media: MediaReferenceInput[];
  taxonomy: StudioClassification;
} {
  return {
    media: references.media.map(toMediaPayload),
    taxonomy: {
      categories: references.taxonomy.categories.map((entry) => ({
        termId: entry.termId,
        isPrimary: entry.isPrimary,
      })),
      regions: references.taxonomy.regions.map((entry) => ({
        termId: entry.termId,
        isPrimary: entry.isPrimary,
      })),
      tags: [...references.taxonomy.tags],
    },
  };
}

export function hasReferenceContent(references: StudioReferences): boolean {
  return (
    references.media.length > 0 ||
    references.taxonomy.categories.length > 0 ||
    references.taxonomy.regions.length > 0 ||
    references.taxonomy.tags.length > 0
  );
}

const CHECKSUM = /^[a-f0-9]{64}$/;

export interface ReferenceBlocker {
  code: string;
  message: string;
}

export interface ReferenceCompleteness {
  mediaCount: number;
  categoryCount: number;
  secondaryCategoryCount: number;
  regionCount: number;
  tagCount: number;
  primaryCategory: string | null;
  hasPrimaryRegion: boolean;
  complete: boolean;
  blockers: ReferenceBlocker[];
}

/**
 * Local completeness mirror of `publication-gates.ts`. The server gate stays
 * authoritative; this only tells the editor what is still missing before a
 * save/submit attempt. Region requirement is policy supplied by the page.
 */
export function evaluateCompleteness(
  references: StudioReferences,
  options: { primaryRegionRequired?: boolean } = {},
): ReferenceCompleteness {
  const blockers: ReferenceBlocker[] = [];
  const media = references.media;
  if (media.length > REFERENCE_LIMITS.maxMedia) {
    blockers.push({
      code: "MEDIA_LIMIT",
      message: `Maksimal ${REFERENCE_LIMITS.maxMedia} media per artikel.`,
    });
  }
  for (const ref of media) {
    const label = ref.alt || ref.caption || ref.asset;
    if (!ref.license.trim() || !ref.credit.trim() || !ref.alt.trim()) {
      blockers.push({
        code: "MEDIA_RIGHTS_INCOMPLETE",
        message: `Lisensi/kredit/alt media "${label}" belum lengkap.`,
      });
    }
    if (!CHECKSUM.test(ref.checksum)) {
      blockers.push({
        code: "MEDIA_CHECKSUM_INVALID",
        message: `Checksum media "${label}" tidak valid.`,
      });
    }
    for (const [field, value] of [
      ["alt", ref.alt],
      ["kredit", ref.credit],
      ["keterangan", ref.caption ?? ""],
      ["catatan sumber", ref.sourceNote ?? ""],
      ["lisensi", ref.license],
    ] as const) {
      if (!isSafePlainText(value)) {
        blockers.push({
          code: "MEDIA_TEXT_UNSAFE",
          message: `Teks ${field} media "${label}" mengandung markup/tautan tidak aman.`,
        });
      }
    }
  }

  const categories = references.taxonomy.categories;
  const primaryCategories = categories.filter((entry) => entry.isPrimary);
  const secondaryCount = categories.length - primaryCategories.length;
  if (primaryCategories.length === 0) {
    blockers.push({
      code: "TAXONOMY_PRIMARY_CATEGORY_MISSING",
      message: "Pilih tepat satu kategori utama.",
    });
  } else if (primaryCategories.length > 1) {
    blockers.push({
      code: "TAXONOMY_PRIMARY_CATEGORY_DUPLICATE",
      message: "Hanya satu kategori utama yang diperbolehkan.",
    });
  }
  if (secondaryCount > REFERENCE_LIMITS.maxSecondaryCategories) {
    blockers.push({
      code: "TAXONOMY_SECONDARY_LIMIT",
      message: `Maksimal ${REFERENCE_LIMITS.maxSecondaryCategories} kategori pendukung.`,
    });
  }
  if (references.taxonomy.tags.length > REFERENCE_LIMITS.maxTags) {
    blockers.push({
      code: "TAXONOMY_TAG_LIMIT",
      message: `Maksimal ${REFERENCE_LIMITS.maxTags} tag.`,
    });
  }
  if (
    new Set(references.taxonomy.tags).size !== references.taxonomy.tags.length
  ) {
    blockers.push({
      code: "TAXONOMY_TAG_DUPLICATE",
      message: "Tag tidak boleh duplikat.",
    });
  }
  const hasPrimaryRegion = references.taxonomy.regions.some(
    (entry) => entry.isPrimary,
  );
  if (options.primaryRegionRequired && !hasPrimaryRegion) {
    blockers.push({
      code: "TAXONOMY_PRIMARY_REGION_MISSING",
      message: "Pilih satu wilayah utama.",
    });
  }

  const completeness: ReferenceCompleteness = {
    mediaCount: media.length,
    categoryCount: categories.length,
    secondaryCategoryCount: secondaryCount,
    regionCount: references.taxonomy.regions.length,
    tagCount: references.taxonomy.tags.length,
    primaryCategory: primaryCategories[0]?.termId ?? null,
    hasPrimaryRegion,
    complete: blockers.length === 0,
    blockers,
  };
  return completeness;
}

/** Safe text for display; invalid values are replaced, never rendered raw. */
export function safeDisplayText(value: string | null | undefined): string {
  if (!value) return "";
  return isSafePlainText(value) ? value : "[teks tidak valid]";
}

/**
 * Structured media/taxonomy diff for the Banding tab. The server diff remains
 * authoritative; this section makes reference-only changes visible in the
 * studio even before the orchestrator extends the server diff payload.
 */
export function diffReferenceSets(
  before: StudioReferences,
  after: StudioReferences,
): DiffChange[] {
  const changes: DiffChange[] = [];
  const beforeMedia = new Map(before.media.map((ref) => [mediaKey(ref), ref]));
  const afterMedia = new Map(after.media.map((ref) => [mediaKey(ref), ref]));

  for (const [key, ref] of afterMedia) {
    const previous = beforeMedia.get(key);
    if (!previous) {
      changes.push({
        field: `media.${ref.asset}`,
        kind: "added",
        after: { variant: ref.variant, alt: ref.alt },
      });
      continue;
    }
    const changedFields: string[] = [];
    if (previous.version !== ref.version) changedFields.push("versi aset");
    if (previous.checksum !== ref.checksum) changedFields.push("checksum");
    if (previous.license !== ref.license) changedFields.push("lisensi");
    if (previous.credit !== ref.credit) changedFields.push("kredit");
    if (previous.alt !== ref.alt) changedFields.push("alt");
    if ((previous.caption ?? "") !== (ref.caption ?? "")) {
      changedFields.push("keterangan");
    }
    if ((previous.sourceNote ?? "") !== (ref.sourceNote ?? "")) {
      changedFields.push("catatan sumber");
    }
    if (changedFields.length > 0) {
      changes.push({
        field: `media.${ref.asset}`,
        kind: "modified",
        after: changedFields,
      });
    }
  }
  for (const [key, ref] of beforeMedia) {
    if (!afterMedia.has(key)) {
      changes.push({
        field: `media.${ref.asset}`,
        kind: "removed",
        before: { variant: ref.variant, alt: ref.alt },
      });
    }
  }

  const categoryKey = (entry: { termId: string; isPrimary: boolean }) =>
    `${entry.termId}:${entry.isPrimary ? "primary" : "secondary"}`;
  const beforeCategories = new Set(before.taxonomy.categories.map(categoryKey));
  const afterCategories = new Set(after.taxonomy.categories.map(categoryKey));
  for (const key of afterCategories) {
    if (!beforeCategories.has(key)) {
      changes.push({ field: `kategori.${key}`, kind: "added" });
    }
  }
  for (const key of beforeCategories) {
    if (!afterCategories.has(key)) {
      changes.push({ field: `kategori.${key}`, kind: "removed" });
    }
  }

  const beforeRegions = new Set(before.taxonomy.regions.map(categoryKey));
  const afterRegions = new Set(after.taxonomy.regions.map(categoryKey));
  for (const key of afterRegions) {
    if (!beforeRegions.has(key)) {
      changes.push({ field: `wilayah.${key}`, kind: "added" });
    }
  }
  for (const key of beforeRegions) {
    if (!afterRegions.has(key)) {
      changes.push({ field: `wilayah.${key}`, kind: "removed" });
    }
  }

  const beforeTags = new Set(before.taxonomy.tags);
  const afterTags = new Set(after.taxonomy.tags);
  for (const tag of afterTags) {
    if (!beforeTags.has(tag)) {
      changes.push({ field: `tag.${tag}`, kind: "added" });
    }
  }
  for (const tag of beforeTags) {
    if (!afterTags.has(tag)) {
      changes.push({ field: `tag.${tag}`, kind: "removed" });
    }
  }

  return changes;
}
