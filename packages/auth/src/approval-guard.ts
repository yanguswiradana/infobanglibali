import "server-only";

import { asc, eq } from "drizzle-orm";
import {
  articleRevisions,
  editorialProfiles,
  revisionAuthors,
  revisionContributors,
  type CmsDatabase,
} from "@ibb/db";
import {
  buildRevisionAttributionManifest,
  type RevisionAttributionManifest,
} from "@ibb/domain";
import { AuthHttpError } from "./security.js";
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

  if (revision.integrityVersion !== "v2") {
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
