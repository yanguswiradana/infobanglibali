import { createHash } from "node:crypto";

import {
  buildRevisionAttributionManifest,
  canonicalJson,
  type RevisionAttributionManifest,
} from "@ibb/domain";

/**
 * Batch 2 / Lane F — explicit v3 revision seal.
 *
 * The v3 digest binds the M03 content snapshot to the attribution manifest
 * *and* to the approval-relevant snapshots of the revision's media and
 * taxonomy references:
 *
 * `sha256(stableStringify({ v: 3, contentHash, authors:[ordered],
 * contributors:[sorted], schemaVersion, media:[{asset, version, variant,
 * checksum, license, credit, alt}], taxonomy:[{kind, term, version, slug}] }))`
 *
 * Manifests are stored next to the digest (`media_manifest`,
 * `taxonomy_manifest`). Verification compares the stored snapshot with the
 * *live* asset/variant/term rows field-for-field. A rename, rights edit,
 * re-version, archive or late-insert therefore invalidates the binding and
 * requires a new revision.
 *
 * Legacy `v1`/`v2` rows are never reinterpreted as v3: callers must keep the
 * existing v1/v2 verification paths and only route `integrity_version = "v3"`
 * rows here. This module is deliberately pure (no database imports); the
 * orchestrator supplies `SealV3Deps` for the live reads.
 */

export const SEAL_V3_INTEGRITY_VERSION = "v3" as const;

export const REVISION_MEDIA_MANIFEST_KEYS = [
  "asset",
  "version",
  "variant",
  "checksum",
  "license",
  "credit",
  "alt",
] as const;

export const REVISION_TAXONOMY_MANIFEST_KEYS = [
  "kind",
  "term",
  "version",
  "slug",
] as const;

export type TaxonomyTermKind = "category" | "region" | "tag";

const TAXONOMY_KINDS: readonly TaxonomyTermKind[] = [
  "category",
  "region",
  "tag",
];

const SHA256_HEX = /^[a-f0-9]{64}$/;

/**
 * Approval-relevant media snapshot exactly as sealed. `asset`/`variant` are
 * immutable ids, `version` is the asset version, `checksum` is the selected
 * (immutable) variant checksum, and the rights fields are the snapshot shown
 * to the reviewer.
 */
export interface MediaManifestEntry {
  asset: string;
  version: number;
  variant: string;
  checksum: string;
  license: string;
  credit: string;
  alt: string;
}

/** Approval-relevant taxonomy snapshot exactly as sealed. */
export interface TaxonomyManifestEntry {
  kind: TaxonomyTermKind;
  term: string;
  version: number;
  slug: string;
}

/** Source row used when *building* a manifest from live rows. */
export interface RevisionMediaSource {
  assetId: string;
  /** Asset version bound at seal time. */
  assetVersion: number;
  variantId: string;
  variantChecksum: string;
  license: string;
  credit: string;
  alt: string;
}

/** Source row used when *building* a manifest from live rows. */
export interface RevisionTaxonomySource {
  kind: TaxonomyTermKind;
  termId: string;
  version: number;
  slug: string;
}

export interface RevisionManifestV3 {
  media: MediaManifestEntry[];
  taxonomy: TaxonomyManifestEntry[];
}

export interface SealV3BindingInput {
  contentHash: string;
  /** Author user ids in sealed display order (order is part of the digest). */
  authors: readonly string[];
  /** Contributor user ids; deduplicated and sorted before sealing. */
  contributors: readonly string[];
  schemaVersion: string;
  media: readonly RevisionMediaSource[];
  taxonomy: readonly RevisionTaxonomySource[];
}

export interface SealV3Sealed {
  integrityVersion: typeof SEAL_V3_INTEGRITY_VERSION;
  sealedDigest: string;
  mediaManifest: MediaManifestEntry[];
  taxonomyManifest: TaxonomyManifestEntry[];
}

export type SealV3Failure =
  | "LEGACY_INTEGRITY_VERSION"
  | "UNSUPPORTED_INTEGRITY_VERSION"
  | "SEAL_INCOMPLETE"
  | "INVALID_MANIFEST"
  | "MANIFEST_MISMATCH"
  | "DIGEST_MISMATCH";

export type SealV3Verification =
  | {
      ok: true;
      digest: string;
      media: MediaManifestEntry[];
      taxonomy: TaxonomyManifestEntry[];
    }
  | { ok: false; reason: SealV3Failure };

export interface StoredSealV3Row {
  contentHash: string;
  schemaVersion: string;
  integrityVersion?: string | null;
  sealedAt?: Date | string | null;
  sealedDigest?: string | null;
  mediaManifest?: unknown;
  taxonomyManifest?: unknown;
}

export interface SealV3Attribution {
  authors: readonly string[];
  contributors: readonly string[];
}

function nonEmptyString(value: unknown, max = 2_048): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  if (keys.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  return keys.every((key) => expectedSet.has(key));
}

function compareBy<T>(keys: readonly (keyof T & string)[]) {
  return (left: T, right: T) => {
    for (const key of keys) {
      const a = String(left[key]);
      const b = String(right[key]);
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  };
}

/**
 * Deterministic canonical order for media entries. The contract's digest shape
 * has no position field, so entries are sorted by `(asset, variant)` before
 * hashing and comparison. Duplicate `(asset, variant)` pairs are rejected by
 * `parse*` because they would make the manifest ambiguous.
 */
export function normalizeMediaManifest(
  entries: readonly MediaManifestEntry[],
): MediaManifestEntry[] {
  return [...entries].sort(compareBy<MediaManifestEntry>(["asset", "variant"]));
}

/** Deterministic canonical order for taxonomy entries `(kind, term)`. */
export function normalizeTaxonomyManifest(
  entries: readonly TaxonomyManifestEntry[],
): TaxonomyManifestEntry[] {
  return [...entries].sort(compareBy<TaxonomyManifestEntry>(["kind", "term"]));
}

export function buildMediaManifestEntry(
  source: RevisionMediaSource,
): MediaManifestEntry {
  return {
    asset: source.assetId,
    version: source.assetVersion,
    variant: source.variantId,
    checksum: source.variantChecksum,
    license: source.license,
    credit: source.credit,
    alt: source.alt,
  };
}

export function buildTaxonomyManifestEntry(
  source: RevisionTaxonomySource,
): TaxonomyManifestEntry {
  return {
    kind: source.kind,
    term: source.termId,
    version: source.version,
    slug: source.slug,
  };
}

/**
 * Build the sealed media manifest from live rows. Throws on a duplicate
 * `(asset, variant)` pair — a revision may reference an asset at most once per
 * variant, and duplicate entries would make the digest ambiguous.
 */
export function buildMediaManifest(
  sources: readonly RevisionMediaSource[],
): MediaManifestEntry[] {
  const entries = sources.map(buildMediaManifestEntry);
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = `${entry.asset}\u0000${entry.variant}`;
    if (seen.has(key)) {
      throw new Error("Duplicate media reference in manifest.");
    }
    seen.add(key);
  }
  return normalizeMediaManifest(entries);
}

/** Build the sealed taxonomy manifest from live rows; duplicate terms throw. */
export function buildTaxonomyManifest(
  sources: readonly RevisionTaxonomySource[],
): TaxonomyManifestEntry[] {
  const entries = sources.map(buildTaxonomyManifestEntry);
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = `${entry.kind}\u0000${entry.term}`;
    if (seen.has(key)) {
      throw new Error("Duplicate taxonomy reference in manifest.");
    }
    seen.add(key);
  }
  return normalizeTaxonomyManifest(entries);
}

function parseMediaEntry(value: unknown): MediaManifestEntry | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!hasExactKeys(record, REVISION_MEDIA_MANIFEST_KEYS)) return null;
  if (!nonEmptyString(record.asset)) return null;
  if (!isPositiveInteger(record.version)) return null;
  if (!nonEmptyString(record.variant)) return null;
  if (
    typeof record.checksum !== "string" ||
    !SHA256_HEX.test(record.checksum)
  ) {
    return null;
  }
  if (!nonEmptyString(record.license)) return null;
  if (!nonEmptyString(record.credit)) return null;
  if (!nonEmptyString(record.alt)) return null;
  return {
    asset: record.asset,
    version: record.version,
    variant: record.variant,
    checksum: record.checksum,
    license: record.license,
    credit: record.credit,
    alt: record.alt,
  };
}

function parseTaxonomyEntry(value: unknown): TaxonomyManifestEntry | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!hasExactKeys(record, REVISION_TAXONOMY_MANIFEST_KEYS)) return null;
  if (
    typeof record.kind !== "string" ||
    !TAXONOMY_KINDS.includes(record.kind as TaxonomyTermKind)
  ) {
    return null;
  }
  if (!nonEmptyString(record.term)) return null;
  if (!isPositiveInteger(record.version)) return null;
  if (!nonEmptyString(record.slug)) return null;
  return {
    kind: record.kind as TaxonomyTermKind,
    term: record.term,
    version: record.version,
    slug: record.slug,
  };
}

function parseManifestArray<T>(
  value: unknown,
  parse: (entry: unknown) => T | null,
): T[] | null {
  if (!Array.isArray(value)) return null;
  const parsed: T[] = [];
  for (const entry of value) {
    const item = parse(entry);
    if (item === null) return null;
    parsed.push(item);
  }
  return parsed;
}

function hasDuplicates(keys: readonly string[]): boolean {
  return new Set(keys).size !== keys.length;
}

/** Parse persisted JSONB manifests, rejecting malformed or ambiguous shapes. */
export function parseRevisionManifestV3(
  mediaManifest: unknown,
  taxonomyManifest: unknown,
):
  | { ok: true; media: MediaManifestEntry[]; taxonomy: TaxonomyManifestEntry[] }
  | { ok: false } {
  const media = parseManifestArray(mediaManifest, parseMediaEntry);
  const taxonomy = parseManifestArray(taxonomyManifest, parseTaxonomyEntry);
  if (!media || !taxonomy) return { ok: false };
  const mediaKeys = media.map(
    (entry) => `${entry.asset}\u0000${entry.variant}`,
  );
  const taxonomyKeys = taxonomy.map(
    (entry) => `${entry.kind}\u0000${entry.term}`,
  );
  if (hasDuplicates(mediaKeys) || hasDuplicates(taxonomyKeys)) {
    return { ok: false };
  }
  return {
    ok: true,
    media: normalizeMediaManifest(media),
    taxonomy: normalizeTaxonomyManifest(taxonomy),
  };
}

/**
 * Canonical v3 digest payload. Exposed for tests and for a single shared
 * serialization with the service; consumers should prefer `sealV3Digest`.
 */
export function sealV3Payload(input: SealV3BindingInput): string {
  const manifest = buildRevisionAttributionManifest({
    authors: input.authors,
    contributors: input.contributors,
  });
  return canonicalJson({
    v: 3,
    contentHash: input.contentHash,
    authors: manifest.authors,
    contributors: manifest.contributors,
    schemaVersion: input.schemaVersion,
    media: buildMediaManifest(input.media),
    taxonomy: buildTaxonomyManifest(input.taxonomy),
  });
}

export function sealV3Digest(input: SealV3BindingInput): string {
  return createHash("sha256").update(sealV3Payload(input)).digest("hex");
}

/**
 * Build every value the service must persist for a new v3 revision. Call after
 * the revision's media/taxonomy membership rows are inserted in the same
 * transaction, immediately before the one-way seal (`sealed_at`).
 */
export function buildSealV3(input: SealV3BindingInput): SealV3Sealed {
  return {
    integrityVersion: SEAL_V3_INTEGRITY_VERSION,
    sealedDigest: sealV3Digest(input),
    mediaManifest: buildMediaManifest(input.media),
    taxonomyManifest: buildTaxonomyManifest(input.taxonomy),
  };
}

function manifestsEqual<T>(left: readonly T[], right: readonly T[]): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * Verify a persisted v3 revision against live rows.
 *
 * `live` is the manifest built from the live membership + asset/variant/term
 * rows (see `loadLiveManifestV3`). It must be the *normalized* manifest.
 *
 * v1/v2 rows return `LEGACY_INTEGRITY_VERSION`; the caller keeps the existing
 * v1/v2 verification path and must not fall back silently.
 */
export function verifyRevisionSealV3(
  row: StoredSealV3Row,
  attribution: SealV3Attribution,
  live: RevisionManifestV3,
): SealV3Verification {
  const integrityVersion = row.integrityVersion ?? "v1";
  if (integrityVersion === "v1" || integrityVersion === "v2") {
    return { ok: false, reason: "LEGACY_INTEGRITY_VERSION" };
  }
  if (integrityVersion !== SEAL_V3_INTEGRITY_VERSION) {
    return { ok: false, reason: "UNSUPPORTED_INTEGRITY_VERSION" };
  }
  if (!row.sealedAt || !row.sealedDigest) {
    return { ok: false, reason: "SEAL_INCOMPLETE" };
  }
  const parsed = parseRevisionManifestV3(
    row.mediaManifest,
    row.taxonomyManifest,
  );
  if (!parsed.ok) {
    return { ok: false, reason: "INVALID_MANIFEST" };
  }
  const liveMedia = normalizeMediaManifest(live.media);
  const liveTaxonomy = normalizeTaxonomyManifest(live.taxonomy);
  if (
    !manifestsEqual(parsed.media, liveMedia) ||
    !manifestsEqual(parsed.taxonomy, liveTaxonomy)
  ) {
    return { ok: false, reason: "MANIFEST_MISMATCH" };
  }
  const expectedDigest = sealV3Digest({
    contentHash: row.contentHash,
    authors: attribution.authors,
    contributors: attribution.contributors,
    schemaVersion: row.schemaVersion,
    media: parsed.media.map((entry) => ({
      assetId: entry.asset,
      assetVersion: entry.version,
      variantId: entry.variant,
      variantChecksum: entry.checksum,
      license: entry.license,
      credit: entry.credit,
      alt: entry.alt,
    })),
    taxonomy: parsed.taxonomy.map((entry) => ({
      kind: entry.kind,
      termId: entry.term,
      version: entry.version,
      slug: entry.slug,
    })),
  });
  if (expectedDigest !== row.sealedDigest) {
    return { ok: false, reason: "DIGEST_MISMATCH" };
  }
  return {
    ok: true,
    digest: row.sealedDigest,
    media: parsed.media,
    taxonomy: parsed.taxonomy,
  };
}

/** A revision's media/taxonomy membership snapshot as stored (ids only). */
export interface RevisionMediaBinding {
  assetId: string;
  variantId: string;
}

export interface RevisionTaxonomyBinding {
  kind: TaxonomyTermKind;
  termId: string;
}

export interface MediaAssetSnapshot {
  id: string;
  version: number;
  license: string | null;
  credit: string | null;
  altText: string | null;
}

export interface MediaVariantSnapshot {
  id: string;
  assetId: string;
  checksum: string;
}

export interface TaxonomyTermSnapshot {
  id: string;
  kind: TaxonomyTermKind;
  version: number;
  slug: string;
}

/**
 * Minimal read surface the orchestrator implements over the real DB. Reads are
 * intentionally row-oriented (no broad queries, no writes) so the verifier
 * cannot mutate state and the wiring stays reviewable.
 */
export interface SealV3Deps {
  loadRevisionMediaBindings(
    revisionId: string,
  ): Promise<readonly RevisionMediaBinding[]>;
  loadMediaAsset(assetId: string): Promise<MediaAssetSnapshot | null>;
  loadMediaVariant(
    assetId: string,
    variantId: string,
  ): Promise<MediaVariantSnapshot | null>;
  loadRevisionTaxonomyBindings(
    revisionId: string,
  ): Promise<readonly RevisionTaxonomyBinding[]>;
  loadTaxonomyTerm(
    kind: TaxonomyTermKind,
    termId: string,
  ): Promise<TaxonomyTermSnapshot | null>;
}

export type LiveManifestResult =
  { ok: true; manifest: RevisionManifestV3 } | { ok: false; missing: string[] };

/**
 * Build the live manifest. A binding whose asset/variant/term row disappeared
 * is reported in `missing`; verification must fail closed rather than treating
 * the reference as absent.
 */
export async function loadLiveManifestV3(
  deps: SealV3Deps,
  revisionId: string,
): Promise<LiveManifestResult> {
  const missing: string[] = [];

  const mediaBindings = await deps.loadRevisionMediaBindings(revisionId);
  const media: RevisionMediaSource[] = [];
  for (const binding of mediaBindings) {
    const [asset, variant] = await Promise.all([
      deps.loadMediaAsset(binding.assetId),
      deps.loadMediaVariant(binding.assetId, binding.variantId),
    ]);
    if (!asset) missing.push(`media_asset:${binding.assetId}`);
    if (!variant) {
      missing.push(`media_variant:${binding.assetId}:${binding.variantId}`);
    }
    if (!asset || !variant) continue;
    media.push({
      assetId: asset.id,
      assetVersion: asset.version,
      variantId: variant.id,
      variantChecksum: variant.checksum,
      license: asset.license ?? "",
      credit: asset.credit ?? "",
      alt: asset.altText ?? "",
    });
  }

  const taxonomyBindings = await deps.loadRevisionTaxonomyBindings(revisionId);
  const taxonomy: RevisionTaxonomySource[] = [];
  for (const binding of taxonomyBindings) {
    const term = await deps.loadTaxonomyTerm(binding.kind, binding.termId);
    if (!term) {
      missing.push(`taxonomy_${binding.kind}:${binding.termId}`);
      continue;
    }
    taxonomy.push({
      kind: term.kind,
      termId: term.id,
      version: term.version,
      slug: term.slug,
    });
  }

  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    manifest: {
      media: buildMediaManifest(media),
      taxonomy: buildTaxonomyManifest(taxonomy),
    },
  };
}

/**
 * Convenience wrapper for read paths: loads live rows and verifies the stored
 * v3 seal. Missing live rows fail closed as `MANIFEST_MISMATCH`.
 */
export async function verifyRevisionSealV3WithDeps(
  deps: SealV3Deps,
  revisionId: string,
  row: StoredSealV3Row,
  attribution: SealV3Attribution,
): Promise<SealV3Verification> {
  const live = await loadLiveManifestV3(deps, revisionId);
  if (!live.ok) return { ok: false, reason: "MANIFEST_MISMATCH" };
  return verifyRevisionSealV3(row, attribution, live.manifest);
}

/**
 * True when a previously approved digest still matches the current binding.
 * Any content, attribution, media-rights or classification edit produces a new
 * digest, so a stale approval can never satisfy this check.
 */
export function isApprovalDigestCurrent(
  approvedDigest: string,
  currentDigest: string,
): boolean {
  return approvedDigest === currentDigest;
}

/** Rebuild the manifest shape from a previously parsed seal result. */
export function toManifestV3(
  digest:
    | SealV3Sealed
    | {
        mediaManifest: MediaManifestEntry[];
        taxonomyManifest: TaxonomyManifestEntry[];
      },
): RevisionManifestV3 {
  return {
    media: normalizeMediaManifest(digest.mediaManifest),
    taxonomy: normalizeTaxonomyManifest(digest.taxonomyManifest),
  };
}

export type { RevisionAttributionManifest };
