import "server-only";

import { and, asc, eq } from "drizzle-orm";
import {
  articleRevisions,
  categories,
  editorialProfiles,
  mediaAssets,
  mediaVariants,
  regions,
  revisionAuthors,
  revisionCategories,
  revisionContributors,
  revisionMedia,
  revisionRegions,
  revisionTags,
  tags,
  type CmsDatabase,
} from "@ibb/db";
import {
  buildRevisionAttributionManifest,
  type RevisionAttributionManifest,
} from "@ibb/domain";
import { AuthHttpError } from "./security.js";
import {
  verifyRevisionSealV3WithDeps,
  type SealV3Deps,
  type TaxonomyTermKind,
} from "./seal-v3.js";
import {
  revisionSealDigest,
  verifyArticleRevisionSealIntegrity,
} from "./service.js";

/**
 * Minimal query surface shared by the pooled database and a transaction.
 * Guard callers may pass either; both expose Drizzle `select`.
 */
export interface ApprovalQueryable {
  select: CmsDatabase["select"];
}

export type ApprovalRevisionRow = typeof articleRevisions.$inferSelect;

export interface SealedRevisionResult {
  revision: ApprovalRevisionRow;
  manifest: RevisionAttributionManifest;
  digest: string;
}

function ineligible(reason: string): AuthHttpError {
  return new AuthHttpError(
    409,
    "APPROVAL_INELIGIBLE",
    `Revision is not eligible for approval (${reason}).`,
  );
}

/**
 * Mandatory guard for EVERY approval and publication-eligibility path.
 *
 * Re-derives the live attribution, re-verifies the Wave 0 v2 seal and returns
 * the exact sealed digest. Unsealed, legacy-v1, unknown-version, tampered or
 * digest-mismatched revisions all fail closed with `APPROVAL_INELIGIBLE`.
 * Never bypass or re-implement this check in a consuming lane.
 */
export async function requireSealedRevision(
  db: ApprovalQueryable,
  revisionId: string,
): Promise<SealedRevisionResult> {
  const [revision] = await db
    .select()
    .from(articleRevisions)
    .where(eq(articleRevisions.id, revisionId))
    .limit(1);

  if (!revision) {
    throw new AuthHttpError(404, "REVISION_NOT_FOUND", "Revision not found.");
  }

  if (
    revision.integrityVersion !== "v2" &&
    revision.integrityVersion !== "v3"
  ) {
    throw ineligible("UNSUPPORTED_INTEGRITY_VERSION");
  }
  if (
    !revision.sealedAt ||
    !revision.sealedDigest ||
    !revision.attributionManifest
  ) {
    throw ineligible("SEAL_INCOMPLETE");
  }

  const authorRows = await db
    .select({ userId: editorialProfiles.userId })
    .from(revisionAuthors)
    .innerJoin(
      editorialProfiles,
      eq(revisionAuthors.profileId, editorialProfiles.id),
    )
    .where(eq(revisionAuthors.revisionId, revisionId))
    .orderBy(asc(revisionAuthors.authorOrder));

  const authors: string[] = [];
  for (const row of authorRows) {
    if (!row.userId) throw ineligible("INVALID_ATTRIBUTION");
    authors.push(row.userId);
  }

  const contributorRows = await db
    .select({ userId: revisionContributors.userId })
    .from(revisionContributors)
    .where(eq(revisionContributors.revisionId, revisionId));

  const manifest = buildRevisionAttributionManifest({
    authors,
    contributors: contributorRows.map((row) => row.userId),
  });

  if (revision.integrityVersion === "v3") {
    return requireSealedRevisionV3(db, revision, manifest);
  }

  const verdict = verifyArticleRevisionSealIntegrity(revision, {
    authors: manifest.authors,
    contributors: manifest.contributors,
  });
  if (!verdict.ok) throw ineligible(verdict.reason);

  const expectedDigest = revisionSealDigest({
    contentHash: revision.contentHash,
    authors: manifest.authors,
    contributors: manifest.contributors,
    schemaVersion: revision.schemaVersion,
  });
  if (expectedDigest !== revision.sealedDigest) {
    throw ineligible("DIGEST_MISMATCH");
  }

  return { revision, manifest, digest: revision.sealedDigest };
}

/**
 * Batch 2 — v3 branch of the guard. Verifies the stored v3 seal against
 * live media/taxonomy rows and recomputes the digest. Fails closed on any
 * mismatch, missing row, or unsealed/legacy input.
 */
async function requireSealedRevisionV3(
  db: ApprovalQueryable,
  revision: ApprovalRevisionRow,
  manifest: RevisionAttributionManifest,
): Promise<SealedRevisionResult> {
  if (!revision.sealedAt || !revision.sealedDigest) {
    throw ineligible("SEAL_INCOMPLETE");
  }
  const sealedDigest: string = revision.sealedDigest;
  const row = revision as ApprovalRevisionRow & {
    mediaManifest?: unknown;
    taxonomyManifest?: unknown;
  };
  const deps: SealV3Deps = {
    loadRevisionMediaBindings: async (revisionId: string) =>
      db
        .select({
          assetId: revisionMedia.assetId,
          variantId: revisionMedia.variantId,
        })
        .from(revisionMedia)
        .where(eq(revisionMedia.revisionId, revisionId)),
    loadMediaAsset: async (assetId: string) => {
      const [asset] = await db
        .select({
          id: mediaAssets.id,
          version: mediaAssets.version,
          license: mediaAssets.license,
          credit: mediaAssets.credit,
          altText: mediaAssets.altText,
        })
        .from(mediaAssets)
        .where(eq(mediaAssets.id, assetId))
        .limit(1);
      return asset ?? null;
    },
    loadMediaVariant: async (assetId: string, variantId: string) => {
      const [variant] = await db
        .select({
          id: mediaVariants.id,
          assetId: mediaVariants.assetId,
          checksum: mediaVariants.checksum,
        })
        .from(mediaVariants)
        .where(
          and(
            eq(mediaVariants.id, variantId),
            eq(mediaVariants.assetId, assetId),
          ),
        )
        .limit(1);
      if (!variant || !variant.checksum) return null;
      return {
        id: variant.id,
        assetId: variant.assetId,
        checksum: variant.checksum,
      };
    },
    loadRevisionTaxonomyBindings: async (revisionId: string) => {
      const [cats, regs, tagRows] = await Promise.all([
        db
          .select({ termId: revisionCategories.categoryId })
          .from(revisionCategories)
          .where(eq(revisionCategories.revisionId, revisionId)),
        db
          .select({ termId: revisionRegions.regionId })
          .from(revisionRegions)
          .where(eq(revisionRegions.revisionId, revisionId)),
        db
          .select({ termId: revisionTags.tagId })
          .from(revisionTags)
          .where(eq(revisionTags.revisionId, revisionId)),
      ]);
      return [
        ...cats.map((entry) => ({
          kind: "category" as const,
          termId: entry.termId,
        })),
        ...regs.map((entry) => ({
          kind: "region" as const,
          termId: entry.termId,
        })),
        ...tagRows.map((entry) => ({
          kind: "tag" as const,
          termId: entry.termId,
        })),
      ];
    },
    loadTaxonomyTerm: async (kind: TaxonomyTermKind, termId: string) => {
      if (kind === "category") {
        const [term] = await db
          .select({
            id: categories.id,
            version: categories.version,
            slug: categories.slug,
          })
          .from(categories)
          .where(eq(categories.id, termId))
          .limit(1);
        return term ? { ...term, kind } : null;
      }
      if (kind === "region") {
        const [term] = await db
          .select({
            id: regions.id,
            version: regions.version,
            slug: regions.slug,
          })
          .from(regions)
          .where(eq(regions.id, termId))
          .limit(1);
        return term ? { ...term, kind } : null;
      }
      const [term] = await db
        .select({ id: tags.id, version: tags.version, slug: tags.slug })
        .from(tags)
        .where(eq(tags.id, termId))
        .limit(1);
      return term ? { ...term, kind } : null;
    },
  };
  const verdict = await verifyRevisionSealV3WithDeps(
    deps,
    revision.id,
    {
      contentHash: revision.contentHash,
      schemaVersion: revision.schemaVersion,
      integrityVersion: revision.integrityVersion,
      sealedAt: revision.sealedAt,
      sealedDigest: revision.sealedDigest,
      mediaManifest: row.mediaManifest,
      taxonomyManifest: row.taxonomyManifest,
    },
    { authors: manifest.authors, contributors: manifest.contributors },
  );
  if (!verdict.ok) throw ineligible(verdict.reason);
  return { revision, manifest, digest: sealedDigest };
}

/**
 * v2 approval digest — a direct re-export of the Wave 0 seal digest so the
 * approval path can never fork the canonical serialization.
 */
export const computeApprovalDigest = revisionSealDigest;

/**
 * Independent-review rule: the immutable actor id must not appear in the
 * revision's frozen author or contributor manifest. Role switching cannot
 * change a user id, so this survives Owner-via-Staff contribution.
 */
export function isMaterialContributor(
  userId: string,
  manifest: Pick<RevisionAttributionManifest, "authors" | "contributors">,
): boolean {
  return (
    manifest.authors.includes(userId) || manifest.contributors.includes(userId)
  );
}
