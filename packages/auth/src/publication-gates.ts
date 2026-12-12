import {
  parseRevisionManifestV3,
  type MediaManifestEntry,
  type TaxonomyManifestEntry,
  type TaxonomyTermKind,
} from "./seal-v3.js";

/**
 * Batch 2 / Lane F — M04 publication eligibility gates for M05 media and M06
 * taxonomy.
 *
 * These are pure check functions over a minimal, read-only dependency surface.
 * The orchestrator swaps them into `WorkflowPublicationDeps.mediaGate` /
 * `taxonomyGate` (manual and scheduled cascades). They never write, never read
 * cookies, and never contain a production bypass flag. M07 public activation
 * remains a separate terminal blocker outside this module.
 *
 * The gate interfaces below are structurally identical to the M04
 * `PublicationGate` contract, duplicated here so this module stays free of
 * server/database imports and can be unit-tested in isolation.
 */

export interface PublicationGateInput {
  articleId: string;
  revisionId: string;
  sealedDigest: string;
  revision: unknown;
  manifest: { authors: readonly string[]; contributors: readonly string[] };
}

export type PublicationGateResult =
  { ok: true } | { ok: false; blockers: readonly string[] };

export interface PublicationGate {
  check(input: PublicationGateInput): Promise<PublicationGateResult>;
}

/** Constants from the Batch 2 contract; exported so UI/completeness agrees. */
export const MAX_SECONDARY_CATEGORIES = 3;
export const MAX_PRIMARY_CATEGORIES = 1;
export const MAX_TAGS = 10;
export const MAX_PRIMARY_REGIONS = 1;

export interface PublicationSealView {
  integrityVersion: string;
  sealedDigest: string;
  mediaManifest: unknown;
  taxonomyManifest: unknown;
}

export interface RevisionMediaBindingView {
  assetId: string;
  variantId: string;
}

export interface MediaAssetView {
  id: string;
  state: string;
  version: number;
  license: string | null;
  credit: string | null;
  altText: string | null;
}

export interface MediaVariantView {
  id: string;
  assetId: string;
  checksum: string;
  /**
   * Variant lifecycle. Only `ready` processed variants are publishable; the
   * gate must read the live row, never accept a caller-supplied "immutable"
   * boolean.
   */
  state: string;
}

export interface MediaGateDeps {
  loadRevisionSeal(revisionId: string): Promise<PublicationSealView | null>;
  loadRevisionMediaBindings(
    revisionId: string,
  ): Promise<readonly RevisionMediaBindingView[]>;
  loadMediaAsset(assetId: string): Promise<MediaAssetView | null>;
  loadMediaVariant(
    assetId: string,
    variantId: string,
  ): Promise<MediaVariantView | null>;
}

export interface TaxonomyClassificationView {
  categories: readonly { termId: string; isPrimary: boolean }[];
  regions: readonly { termId: string; isPrimary: boolean }[];
  tags: readonly { termId: string }[];
}

export interface TaxonomyTermView {
  id: string;
  kind: TaxonomyTermKind;
  version: number;
  slug: string;
  state: string;
}

export interface TaxonomyGateDeps {
  loadRevisionSeal(revisionId: string): Promise<PublicationSealView | null>;
  loadRevisionClassification(
    revisionId: string,
  ): Promise<TaxonomyClassificationView>;
  loadTaxonomyTerms(
    kind: TaxonomyTermKind,
    termIds: readonly string[],
  ): Promise<readonly TaxonomyTermView[]>;
}

export interface MediaGateOptions {
  /** Require at least one media reference (default: media is optional). */
  requireMedia?: boolean;
}

export interface TaxonomyGateOptions {
  /**
   * Whether a primary region is mandatory for this article. A fixed boolean or
   * a policy callback; defaults to `false` (policy is supplied by the
   * orchestrator from the article's desk/authority configuration).
   */
  primaryRegionRequired?:
    boolean | ((input: PublicationGateInput) => boolean | Promise<boolean>);
}

const ACTIVE_TERM_STATE = "active";
const READY_ASSET_STATE = "ready";

function isNonEmpty(value: string | null): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function dedupe(blockers: readonly string[]): string[] {
  return Array.from(new Set(blockers));
}

function fail(blockers: readonly string[]): PublicationGateResult {
  return { ok: false, blockers: dedupe(blockers) };
}

function mediaKey(
  entry: Pick<MediaManifestEntry, "asset" | "variant">,
): string {
  return `${entry.asset}\u0000${entry.variant}`;
}

function bindingKey(entry: RevisionMediaBindingView): string {
  return `${entry.assetId}\u0000${entry.variantId}`;
}

function taxonomyKey(
  entry: Pick<TaxonomyManifestEntry, "kind" | "term">,
): string {
  return `${entry.kind}\u0000${entry.term}`;
}

interface ParsedSeal {
  media: MediaManifestEntry[];
  taxonomy: TaxonomyManifestEntry[];
}

function checkSeal(
  seal: PublicationSealView | null,
  input: PublicationGateInput,
  blockerPrefix: "MEDIA" | "TAXONOMY",
): { blockers: string[]; parsed: ParsedSeal | null; defer: boolean } {
  const blockers: string[] = [];
  if (!seal) {
    blockers.push(`${blockerPrefix}_SEAL_MISSING`);
    return { blockers, parsed: null, defer: false };
  }
  // Legacy v1/v2 revisions have no reference manifest and keep their M04
  // publication path; the gates must not fail closed on them. New eligible
  // revisions seal as v3 and are checked here.
  if (seal.integrityVersion === "v1" || seal.integrityVersion === "v2") {
    return { blockers, parsed: null, defer: true };
  }
  if (seal.integrityVersion !== "v3") {
    blockers.push(`${blockerPrefix}_SEAL_UNSUPPORTED`);
    return { blockers, parsed: null, defer: false };
  }
  if (seal.sealedDigest !== input.sealedDigest) {
    blockers.push(`${blockerPrefix}_SEAL_DIGEST_STALE`);
  }
  const parsed = parseRevisionManifestV3(
    seal.mediaManifest,
    seal.taxonomyManifest,
  );
  if (!parsed.ok) {
    blockers.push(`${blockerPrefix}_MANIFEST_INVALID`);
    return { blockers, parsed: null, defer: false };
  }
  return { blockers, parsed, defer: false };
}

/**
 * Media eligibility:
 * asset exists + state `ready` + rights complete (license/credit/alt) +
 * variant state `ready` + checksum matches the sealed manifest + every
 * reference is bound and the manifest equals the live membership.
 */
export function createMediaGate(
  deps: MediaGateDeps,
  options: MediaGateOptions = {},
): PublicationGate {
  return {
    async check(input: PublicationGateInput): Promise<PublicationGateResult> {
      const sealResult = checkSeal(
        await deps.loadRevisionSeal(input.revisionId),
        input,
        "MEDIA",
      );
      const blockers = [...sealResult.blockers];
      if (sealResult.defer) return { ok: true };
      if (!sealResult.parsed) return fail(blockers);

      const manifest = sealResult.parsed.media;
      const bindings = await deps.loadRevisionMediaBindings(input.revisionId);
      const manifestKeys = new Set(manifest.map(mediaKey));
      const bindingKeys = new Set(bindings.map(bindingKey));

      if (options.requireMedia && manifest.length === 0) {
        blockers.push("MEDIA_REQUIRED");
      }
      if (manifest.length !== bindings.length) {
        blockers.push("MEDIA_REF_UNBOUND");
      }
      for (const binding of bindings) {
        if (!manifestKeys.has(bindingKey(binding))) {
          blockers.push("MEDIA_REF_UNBOUND");
        }
      }

      for (const entry of manifest) {
        if (!bindingKeys.has(mediaKey(entry))) {
          blockers.push("MEDIA_REF_UNBOUND");
        }
        const [asset, variant] = await Promise.all([
          deps.loadMediaAsset(entry.asset),
          deps.loadMediaVariant(entry.asset, entry.variant),
        ]);
        if (!asset) {
          blockers.push("MEDIA_ASSET_MISSING");
          continue;
        }
        if (asset.state !== READY_ASSET_STATE) {
          blockers.push("MEDIA_NOT_READY");
        }
        if (
          !isNonEmpty(asset.license) ||
          !isNonEmpty(asset.credit) ||
          !isNonEmpty(asset.altText)
        ) {
          blockers.push("MEDIA_RIGHTS_INCOMPLETE");
        }
        if (asset.version !== entry.version) {
          blockers.push("MEDIA_ASSET_VERSION_MISMATCH");
        }
        if (
          asset.license !== entry.license ||
          asset.credit !== entry.credit ||
          asset.altText !== entry.alt
        ) {
          blockers.push("MEDIA_RIGHTS_MISMATCH");
        }
        if (!variant) {
          blockers.push("MEDIA_VARIANT_MISSING");
          continue;
        }
        if (variant.assetId !== entry.asset) {
          blockers.push("MEDIA_VARIANT_MISMATCH");
        }
        if (variant.state !== READY_ASSET_STATE) {
          blockers.push("MEDIA_VARIANT_NOT_READY");
        }
        if (variant.checksum !== entry.checksum) {
          blockers.push("MEDIA_CHECKSUM_MISMATCH");
        }
      }

      return blockers.length === 0 ? { ok: true } : fail(blockers);
    },
  };
}

async function resolvePrimaryRegionRequired(
  option: TaxonomyGateOptions["primaryRegionRequired"],
  input: PublicationGateInput,
): Promise<boolean> {
  if (typeof option === "function") return option(input);
  return option ?? false;
}

/**
 * Taxonomy eligibility:
 * classification complete (exactly 1 primary category, ≤3 secondary, primary
 * region when required, ≤10 tags) + terms exist and are `active` + sealed
 * manifest equals the live terms (field-for-field) + terms are bound to the
 * revision classification.
 */
export function createTaxonomyGate(
  deps: TaxonomyGateDeps,
  options: TaxonomyGateOptions = {},
): PublicationGate {
  return {
    async check(input: PublicationGateInput): Promise<PublicationGateResult> {
      const sealResult = checkSeal(
        await deps.loadRevisionSeal(input.revisionId),
        input,
        "TAXONOMY",
      );
      const blockers = [...sealResult.blockers];
      if (sealResult.defer) return { ok: true };
      if (!sealResult.parsed) return fail(blockers);

      const classification = await deps.loadRevisionClassification(
        input.revisionId,
      );
      const categories = classification.categories;
      const regions = classification.regions;
      const tags = classification.tags;

      const primaryCategories = categories.filter(
        (entry) => entry.isPrimary,
      ).length;
      const secondaryCategories = categories.length - primaryCategories;
      if (primaryCategories === 0) {
        blockers.push("TAXONOMY_PRIMARY_CATEGORY_MISSING");
      } else if (primaryCategories > MAX_PRIMARY_CATEGORIES) {
        blockers.push("TAXONOMY_PRIMARY_CATEGORY_DUPLICATE");
      }
      if (secondaryCategories > MAX_SECONDARY_CATEGORIES) {
        blockers.push("TAXONOMY_SECONDARY_LIMIT");
      }
      if (tags.length > MAX_TAGS) {
        blockers.push("TAXONOMY_TAG_LIMIT");
      }
      const tagIds = new Set(tags.map((tag) => tag.termId));
      if (tagIds.size !== tags.length) {
        blockers.push("TAXONOMY_TAG_DUPLICATE");
      }

      const primaryRegions = regions.filter((entry) => entry.isPrimary).length;
      if (primaryRegions > MAX_PRIMARY_REGIONS) {
        blockers.push("TAXONOMY_PRIMARY_REGION_DUPLICATE");
      }
      if (
        (await resolvePrimaryRegionRequired(
          options.primaryRegionRequired,
          input,
        )) &&
        primaryRegions === 0
      ) {
        blockers.push("TAXONOMY_PRIMARY_REGION_MISSING");
      }

      const categoryIds = categories.map((entry) => entry.termId);
      const regionIds = regions.map((entry) => entry.termId);
      const tagTermIds = tags.map((entry) => entry.termId);
      const [categoryTerms, regionTerms, tagTerms] = await Promise.all([
        deps.loadTaxonomyTerms("category", categoryIds),
        deps.loadTaxonomyTerms("region", regionIds),
        deps.loadTaxonomyTerms("tag", tagTermIds),
      ]);

      const termsByKind: Record<TaxonomyTermKind, readonly TaxonomyTermView[]> =
        {
          category: categoryTerms,
          region: regionTerms,
          tag: tagTerms,
        };
      const liveByKey = new Map<string, TaxonomyTermView>();
      for (const kind of ["category", "region", "tag"] as const) {
        for (const term of termsByKind[kind]) {
          liveByKey.set(taxonomyKey({ kind, term: term.id }), term);
        }
      }

      const expectedEntries: TaxonomyManifestEntry[] = [];
      for (const [kind, ids] of [
        ["category", categoryIds],
        ["region", regionIds],
        ["tag", tagTermIds],
      ] as const) {
        for (const termId of ids) {
          const term = liveByKey.get(taxonomyKey({ kind, term: termId }));
          if (!term) {
            blockers.push("TAXONOMY_TERM_MISSING");
            continue;
          }
          if (term.state !== ACTIVE_TERM_STATE) {
            blockers.push("TAXONOMY_TERM_INELIGIBLE");
          }
          expectedEntries.push({
            kind,
            term: term.id,
            version: term.version,
            slug: term.slug,
          });
        }
      }

      const manifest = sealResult.parsed.taxonomy;
      const manifestByKey = new Map(
        manifest.map((entry) => [taxonomyKey(entry), entry]),
      );
      const expectedByKey = new Map(
        expectedEntries.map((entry) => [taxonomyKey(entry), entry]),
      );
      if (
        manifest.length !== expectedEntries.length ||
        manifest.some((entry) => !expectedByKey.has(taxonomyKey(entry))) ||
        expectedEntries.some((entry) => !manifestByKey.has(taxonomyKey(entry)))
      ) {
        blockers.push("TAXONOMY_MANIFEST_MISMATCH");
      } else {
        for (const entry of expectedEntries) {
          const sealed = manifestByKey.get(taxonomyKey(entry));
          if (
            !sealed ||
            sealed.version !== entry.version ||
            sealed.slug !== entry.slug
          ) {
            blockers.push("TAXONOMY_MANIFEST_MISMATCH");
            break;
          }
        }
      }

      return blockers.length === 0 ? { ok: true } : fail(blockers);
    },
  };
}
