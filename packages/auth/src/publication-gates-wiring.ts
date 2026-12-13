import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import {
  articleRevisions,
  categories,
  mediaAssets,
  mediaVariants,
  regions,
  revisionCategories,
  revisionMedia,
  revisionRegions,
  revisionTags,
  tags,
  type CmsDatabase,
} from "@ibb/db";
import {
  createMediaGate,
  createTaxonomyGate,
  type MediaGateDeps,
  type PublicationGate,
  type TaxonomyGateDeps,
  type TaxonomyGateOptions,
} from "./publication-gates.js";

/** Minimal query surface: pooled database or an in-flight transaction. */
export type GateQueryable = Pick<CmsDatabase, "select">;

function mediaDeps(db: GateQueryable): MediaGateDeps {
  return {
    loadRevisionSeal: async (revisionId: string) => {
      const [row] = await db
        .select({
          integrityVersion: articleRevisions.integrityVersion,
          sealedDigest: articleRevisions.sealedDigest,
          mediaManifest: articleRevisions.mediaManifest,
          taxonomyManifest: articleRevisions.taxonomyManifest,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, revisionId))
        .limit(1);
      if (!row) return null;
      // v1/v2 rows defer to the M04 path before the digest is compared;
      // a missing digest on any version fails closed downstream.
      return { ...row, sealedDigest: row.sealedDigest ?? "" };
    },
    loadRevisionMediaBindings: async (revisionId: string) =>
      db
        .select({
          assetId: revisionMedia.assetId,
          variantId: revisionMedia.variantId,
        })
        .from(revisionMedia)
        .where(eq(revisionMedia.revisionId, revisionId)),
    loadMediaAsset: async (assetId: string) => {
      const [row] = await db
        .select({
          id: mediaAssets.id,
          state: mediaAssets.state,
          version: mediaAssets.version,
          license: mediaAssets.license,
          credit: mediaAssets.credit,
          altText: mediaAssets.altText,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, assetId))
        .limit(1);
      return row ?? null;
    },
    loadMediaVariant: async (assetId: string, variantId: string) => {
      const [row] = await db
        .select({
          id: mediaVariants.id,
          assetId: mediaVariants.assetId,
          checksum: mediaVariants.checksum,
          state: mediaVariants.state,
        })
        .from(mediaVariants)
        .where(
          and(
            eq(mediaVariants.id, variantId),
            eq(mediaVariants.assetId, assetId),
          ),
        )
        .limit(1);
      if (!row || !row.checksum) return null;
      return {
        id: row.id,
        assetId: row.assetId,
        checksum: row.checksum,
        state: row.state,
      };
    },
  };
}

function taxonomyDeps(db: GateQueryable): TaxonomyGateDeps {
  return {
    loadRevisionSeal: async (revisionId: string) => {
      const [row] = await db
        .select({
          integrityVersion: articleRevisions.integrityVersion,
          sealedDigest: articleRevisions.sealedDigest,
          mediaManifest: articleRevisions.mediaManifest,
          taxonomyManifest: articleRevisions.taxonomyManifest,
        })
        .from(articleRevisions)
        .where(eq(articleRevisions.id, revisionId))
        .limit(1);
      if (!row) return null;
      return { ...row, sealedDigest: row.sealedDigest ?? "" };
    },
    loadRevisionClassification: async (revisionId: string) => {
      const [cats, regs, tagRows] = await Promise.all([
        db
          .select({
            termId: revisionCategories.categoryId,
            isPrimary: revisionCategories.isPrimary,
          })
          .from(revisionCategories)
          .where(eq(revisionCategories.revisionId, revisionId)),
        db
          .select({
            termId: revisionRegions.regionId,
            isPrimary: revisionRegions.isPrimary,
          })
          .from(revisionRegions)
          .where(eq(revisionRegions.revisionId, revisionId)),
        db
          .select({ termId: revisionTags.tagId })
          .from(revisionTags)
          .where(eq(revisionTags.revisionId, revisionId)),
      ]);
      return { categories: cats, regions: regs, tags: tagRows };
    },
    loadTaxonomyTerms: async (kind, termIds: readonly string[]) => {
      if (termIds.length === 0) return [];
      const ids = [...termIds];
      if (kind === "category") {
        const rows = await db
          .select({
            id: categories.id,
            version: categories.version,
            slug: categories.slug,
            state: categories.state,
          })
          .from(categories)
          .where(inArray(categories.id, ids));
        return rows.map((row) => ({ ...row, kind: "category" as const }));
      }
      if (kind === "region") {
        const rows = await db
          .select({
            id: regions.id,
            version: regions.version,
            slug: regions.slug,
            state: regions.state,
          })
          .from(regions)
          .where(inArray(regions.id, ids));
        return rows.map((row) => ({ ...row, kind: "region" as const }));
      }
      const rows = await db
        .select({
          id: tags.id,
          version: tags.version,
          slug: tags.slug,
          state: tags.state,
        })
        .from(tags)
        .where(inArray(tags.id, ids));
      return rows.map((row) => ({ ...row, kind: "tag" as const }));
    },
  };
}

/**
 * Default production gates: real eligibility over live rows. Legacy v1/v2
 * revisions defer to the M04 path; v3 revisions are fully checked. Never a
 * bypass flag.
 */
export function createDefaultMediaGate(db: GateQueryable): PublicationGate {
  return createMediaGate(mediaDeps(db));
}

export function createDefaultTaxonomyGate(
  db: GateQueryable,
  options?: TaxonomyGateOptions,
): PublicationGate {
  return createTaxonomyGate(taxonomyDeps(db), options);
}
