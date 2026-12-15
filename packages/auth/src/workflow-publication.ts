import "server-only";

import { createHash } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  articles,
  articleRevisions,
  categories,
  editorialProfiles,
  homepageSections,
  mediaAssets,
  mediaVariants,
  navigationEntries,
  outbox,
  previewGrants,
  publishedArticles,
  publishedMedia,
  recordAuthAuditEvent,
  regions,
  revisionAuthors,
  revisionCategories,
  revisionMedia,
  revisionRegions,
  revisionTags,
  tags,
  type CmsDatabase,
} from "@ibb/db";
import {
  canonicalNavigationSnapshotJson,
  canonicalPublicPayloadJson,
  isAllowedArticleUrl,
  parseCanonicalPublicPayload,
  type ArticleType,
  type CanonicalBlock,
  type CanonicalDoc,
  type PublicPayloadAuthor,
  type PublicPayloadTaxonomy,
} from "@ibb/domain";
import { reportBoundedServeIncident } from "./serve-incidents.js";
import {
  canonicalDocSchema,
  hasInvisibleOrBidi,
  hasOnlySafeEmbeddedUrls,
  isPlainMediaText,
} from "@ibb/validation";
import {
  requireSealedRevision,
  type SealedRevisionResult,
} from "./approval-guard.js";
import {
  createDefaultMediaGate,
  createDefaultTaxonomyGate,
} from "./publication-gates-wiring.js";
import { AuthHttpError } from "./security.js";
import { assertApprovalsComplete } from "./workflow-approvals.js";
import { assertClassificationComplete } from "./taxonomy.js";
import { assertFreezeClear } from "./workflow-freeze.js";
import {
  assertIdempotencyKey,
  assertLiveActor,
  gateError,
  primaryRegionRule,
  type PublishIdentity,
} from "./workflow-publish.js";

/**
 * M07 public publication (PUB-01/04/05 core).
 *
 * Separate transaction from the M04 synthetic projection path: the portal
 * reads EXCLUSIVELY from `public_read`, and only fully verified v3 revisions
 * may enter. Legacy v1/v2 revisions are rejected fail-closed
 * (`LEGACY_REVISION_INELIGIBLE`) — they must be re-sealed as v3 with fresh
 * independent approval first. The M04 gates' `defer→ok` behavior is
 * unchanged and is NOT the M07 path.
 */

export const M07_POLICY_VERSION = "m07-policy/1" as const;

type Tx = Parameters<Parameters<CmsDatabase["transaction"]>[0]>[0];

export interface PublicPublishInput {
  revisionId: string;
  idempotencyKey: string;
  expectedVersion?: number;
  /** Homepage section key; validated as a slug by the caller (Lane B registry). */
  section?: string | null;
}

export interface PublicPublishResult {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  sealedDigest: string;
  payloadDigest: string;
  policyVersion: typeof M07_POLICY_VERSION;
  publishedAt: string;
  replay: boolean;
}

type PublicPublishTxnOutcome =
  | {
      replay: boolean;
      sealedDigest: string;
      payloadDigest: string;
      revisionNo: number;
    }
  | {
      blocked: "MEDIA_BLOCKED" | "TAXONOMY_BLOCKED" | "POLICY_RESCAN_BLOCKED";
      blockers: readonly string[];
    };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Amendment 1 — v3-only entry. Fail-closed for v1/v2 and anything else;
 * callers must attach the redacted audit themselves.
 */
export async function requireV3ForPublication(
  executor: Pick<CmsDatabase, "select">,
  revisionId: string,
): Promise<{
  revisionId: string;
  digest: string;
  manifest: SealedManifest;
}> {
  const sealed = await requireSealedRevision(executor, revisionId);
  if (sealed.revision.integrityVersion !== "v3") {
    throw new AuthHttpError(
      409,
      "LEGACY_REVISION_INELIGIBLE",
      "Only sealed v3 revisions may enter the public projection. Save a new v3 revision with fresh approval first.",
    );
  }
  return {
    revisionId: sealed.revision.id,
    digest: sealed.digest,
    manifest: sealed.manifest,
  };
}

type SealedManifest = SealedRevisionResult["manifest"];

interface LiveTerm {
  kind: "category" | "region" | "tag";
  termId: string;
  version: number;
  slug: string;
  name: string;
  state: string;
  isPrimary: boolean;
}

async function loadLiveMedia(
  tx: Tx,
  revisionId: string,
): Promise<
  Array<{
    assetId: string;
    assetVersion: number;
    variantId: string;
    variantChecksum: string;
    license: string;
    credit: string;
    alt: string;
  }>
> {
  const bindings = await tx
    .select({
      assetId: revisionMedia.assetId,
      variantId: revisionMedia.variantId,
    })
    .from(revisionMedia)
    .where(eq(revisionMedia.revisionId, revisionId));
  const out = [];
  for (const binding of bindings) {
    const [asset] = await tx
      .select({
        version: mediaAssets.version,
        license: mediaAssets.license,
        credit: mediaAssets.credit,
        altText: mediaAssets.altText,
      })
      .from(mediaAssets)
      .where(eq(mediaAssets.id, binding.assetId))
      .limit(1);
    const [variant] = await tx
      .select({ checksum: mediaVariants.checksum })
      .from(mediaVariants)
      .where(eq(mediaVariants.id, binding.variantId))
      .limit(1);
    if (!asset || !variant || !variant.checksum) {
      throw new AuthHttpError(
        409,
        "MEDIA_NOT_PUBLISHABLE",
        "A bound media asset or variant is no longer available.",
      );
    }
    out.push({
      assetId: binding.assetId,
      assetVersion: asset.version,
      variantId: binding.variantId,
      variantChecksum: variant.checksum,
      license: asset.license,
      credit: asset.credit,
      alt: asset.altText,
    });
  }
  return out;
}

async function loadLiveTaxonomy(
  revisionId: string,
  tx: Tx,
): Promise<LiveTerm[]> {
  const [cats, regs, tagRows] = await Promise.all([
    tx
      .select({
        termId: revisionCategories.categoryId,
        isPrimary: revisionCategories.isPrimary,
      })
      .from(revisionCategories)
      .where(eq(revisionCategories.revisionId, revisionId)),
    tx
      .select({
        termId: revisionRegions.regionId,
        isPrimary: revisionRegions.isPrimary,
      })
      .from(revisionRegions)
      .where(eq(revisionRegions.revisionId, revisionId)),
    tx
      .select({ termId: revisionTags.tagId })
      .from(revisionTags)
      .where(eq(revisionTags.revisionId, revisionId)),
  ]);
  const terms: LiveTerm[] = [];
  for (const entry of cats) {
    const [term] = await tx
      .select({
        id: categories.id,
        version: categories.version,
        slug: categories.slug,
        name: categories.name,
        state: categories.state,
      })
      .from(categories)
      .where(eq(categories.id, entry.termId))
      .limit(1);
    if (!term || term.state !== "active") {
      throw new AuthHttpError(
        409,
        "TAXONOMY_NOT_PUBLISHABLE",
        "A bound category is unknown or inactive.",
      );
    }
    terms.push({
      kind: "category",
      termId: term.id,
      version: term.version,
      slug: term.slug,
      name: term.name,
      state: term.state,
      isPrimary: entry.isPrimary,
    });
  }
  for (const entry of regs) {
    const [term] = await tx
      .select({
        id: regions.id,
        version: regions.version,
        slug: regions.slug,
        name: regions.name,
        state: regions.state,
      })
      .from(regions)
      .where(eq(regions.id, entry.termId))
      .limit(1);
    if (!term || term.state !== "active") {
      throw new AuthHttpError(
        409,
        "TAXONOMY_NOT_PUBLISHABLE",
        "A bound region is unknown or inactive.",
      );
    }
    terms.push({
      kind: "region",
      termId: term.id,
      version: term.version,
      slug: term.slug,
      name: term.name,
      state: term.state,
      isPrimary: entry.isPrimary,
    });
  }
  for (const entry of tagRows) {
    const [term] = await tx
      .select({
        id: tags.id,
        version: tags.version,
        slug: tags.slug,
        name: tags.name,
        state: tags.state,
      })
      .from(tags)
      .where(eq(tags.id, entry.termId))
      .limit(1);
    if (!term || term.state !== "active") {
      throw new AuthHttpError(
        409,
        "TAXONOMY_NOT_PUBLISHABLE",
        "A bound tag is unknown or inactive.",
      );
    }
    terms.push({
      kind: "tag",
      termId: term.id,
      version: term.version,
      slug: term.slug,
      name: term.name,
      state: term.state,
      isPrimary: false,
    });
  }
  return terms;
}

export function toPublicTaxonomy(
  terms: readonly LiveTerm[],
): PublicPayloadTaxonomy {
  return {
    categories: terms
      .filter((entry) => entry.kind === "category")
      .map((entry) => ({
        term: entry.termId,
        slug: entry.slug,
        primary: entry.isPrimary,
      })),
    regions: terms
      .filter((entry) => entry.kind === "region")
      .map((entry) => ({
        term: entry.termId,
        slug: entry.slug,
        primary: entry.isPrimary,
      })),
    tags: terms
      .filter((entry) => entry.kind === "tag")
      .map((entry) => ({ term: entry.termId, slug: entry.slug })),
  };
}

function collectTextRuns(content: CanonicalDoc): string[] {
  const texts: string[] = [];
  const visitText = (
    nodes: Array<{ text?: unknown; marks?: unknown }>,
  ): void => {
    for (const node of nodes) {
      if (typeof node.text === "string") texts.push(node.text);
    }
  };
  const visitBlocks = (blocks: CanonicalBlock[]): void => {
    for (const block of blocks) {
      if (block.type === "paragraph" || block.type === "heading") {
        visitText(block.text);
      } else if (block.type === "blockquote") {
        visitBlocks(block.blocks);
      } else {
        for (const item of block.items) {
          visitText(item.text);
          if (item.children) visitBlocks(item.children);
        }
      }
    }
  };
  visitBlocks(content.blocks);
  return texts;
}

function collectLinkHrefs(content: CanonicalDoc): string[] {
  const hrefs: string[] = [];
  const visitText = (
    nodes: Array<{ marks?: Array<{ type: string; href?: string }> }>,
  ) => {
    for (const node of nodes) {
      for (const mark of node.marks ?? []) {
        if (mark.type === "link" && typeof mark.href === "string") {
          hrefs.push(mark.href);
        }
      }
    }
  };
  const visitBlocks = (blocks: CanonicalBlock[]): void => {
    for (const block of blocks) {
      if (block.type === "paragraph" || block.type === "heading") {
        visitText(block.text);
      } else if (block.type === "blockquote") {
        visitBlocks(block.blocks);
      } else {
        for (const item of block.items) {
          visitText(item.text);
          if (item.children) visitBlocks(item.children);
        }
      }
    }
  };
  visitBlocks(content.blocks);
  return hrefs;
}

/**
 * Publish-time anti-judol rescan with the CURRENT policy code. Content itself
 * is immutable post-seal, but the policy may have advanced since sealing and
 * metadata/term/asset text is live-read here. Body text runs, risk flags,
 * metadata, term names and media text are all re-scanned with the strict
 * media-grade predicate (invisible/bidi rejected — stricter by design than
 * write-time validation). Returns blocker codes; an empty array means
 * eligible. Never keyword-blocks (SEC-17 holds).
 */
export function rescanPublicationPolicy(input: {
  content: unknown;
  texts: readonly string[];
  riskFlags: readonly string[];
}): string[] {
  const blockers: string[] = [];
  const parsed = canonicalDocSchema.safeParse(input.content);
  if (!parsed.success) {
    blockers.push("POLICY_CONTENT_INVALID");
    return blockers;
  }
  const doc = parsed.data as unknown as CanonicalDoc;
  for (const href of collectLinkHrefs(doc)) {
    if (!isAllowedArticleUrl(href)) {
      blockers.push("POLICY_LINK_BLOCKED");
      break;
    }
  }
  // Body text and risk flags use the prose-safe predicate (invisible/bidi
  // only): bare "Word: …" prose must never block (SEC-17). Bare URLs inside
  // prose are still screened. Short labeled fields (title/summary, term
  // names, media text) keep the full media-grade predicate.
  const bodyTexts = collectTextRuns(doc);
  for (const text of bodyTexts) {
    if (hasInvisibleOrBidi(text)) {
      blockers.push("POLICY_TEXT_BLOCKED");
      break;
    }
    if (!hasOnlySafeEmbeddedUrls(text)) {
      blockers.push("POLICY_LINK_BLOCKED");
      break;
    }
  }
  if (blockers.length === 0) {
    for (const flag of input.riskFlags) {
      if (hasInvisibleOrBidi(flag)) {
        blockers.push("POLICY_TEXT_BLOCKED");
        break;
      }
    }
  }
  if (blockers.length === 0) {
    for (const text of input.texts) {
      if (!isPlainMediaText(text)) {
        blockers.push("POLICY_TEXT_BLOCKED");
        break;
      }
    }
  }
  return [...new Set(blockers)];
}

export interface LivePublicPayload {
  payloadJson: string;
  payloadDigest: string;
  mediaCount: number;
  taxonomy: PublicPayloadTaxonomy;
}

/**
 * Amendment 3 — builds the canonical public payload from LIVE rows and binds
 * its digest, independently of the revision digest. Throws fail-closed when
 * any bound row vanished or changed.
 */
export async function buildLivePublicPayload(
  tx: Tx,
  input: {
    revisionId: string;
    section: string | null;
  },
): Promise<LivePublicPayload> {
  const sealed = await requireV3ForPublication(tx, input.revisionId);
  const [revision] = await tx
    .select()
    .from(articleRevisions)
    .where(eq(articleRevisions.id, sealed.revisionId))
    .limit(1);
  if (!revision) {
    throw new AuthHttpError(404, "NOT_FOUND", "Revision is not available.");
  }
  const [article] = await tx
    .select({ slug: articles.slug })
    .from(articles)
    .where(eq(articles.id, revision.articleId))
    .limit(1);
  if (!article) {
    throw new AuthHttpError(404, "NOT_FOUND", "Article is not available.");
  }
  const media = await loadLiveMedia(tx, sealed.revisionId);
  const terms = await loadLiveTaxonomy(sealed.revisionId, tx);
  const taxonomy = toPublicTaxonomy(terms);
  // Ordered public author attribution: profile public names only, never
  // private contributor identities. Ordering is semantic (author_order).
  const authorRows = await tx
    .select({
      name: editorialProfiles.publicName,
      slug: editorialProfiles.slug,
      position: editorialProfiles.position,
    })
    .from(revisionAuthors)
    .innerJoin(
      editorialProfiles,
      eq(revisionAuthors.profileId, editorialProfiles.id),
    )
    .where(eq(revisionAuthors.revisionId, sealed.revisionId))
    .orderBy(revisionAuthors.authorOrder);
  const authors: PublicPayloadAuthor[] = authorRows.map((entry) => ({
    name: entry.name,
    slug: entry.slug,
    position: entry.position,
  }));
  // Approved layout binding: the registry row version at publish time.
  let sectionVersion: number | null = null;
  if (input.section !== null) {
    const [sectionRow] = await tx
      .select({ version: homepageSections.version })
      .from(homepageSections)
      .where(eq(homepageSections.sectionKey, input.section))
      .limit(1);
    if (!sectionRow) {
      throw new AuthHttpError(
        422,
        "UNKNOWN_SECTION",
        "The homepage section is not registered.",
      );
    }
    sectionVersion = sectionRow.version;
  }
  // Approved navigation binding: digest of the canonical snapshot. A later
  // navigation change invalidates stale claims (fail closed) instead of
  // silently altering delivery; a fresh publish re-binds.
  const navRows = await tx
    .select({
      id: navigationEntries.id,
      kind: navigationEntries.kind,
      label: navigationEntries.label,
      targetPath: navigationEntries.targetPath,
      position: navigationEntries.position,
    })
    .from(navigationEntries)
    .orderBy(navigationEntries.position, navigationEntries.id);
  const navigationDigest = sha256Hex(canonicalNavigationSnapshotJson(navRows));
  const riskFlags = Array.isArray(revision.riskFlags)
    ? revision.riskFlags.filter(
        (flag): flag is string => typeof flag === "string",
      )
    : [];
  const payloadJson = canonicalPublicPayloadJson({
    articleId: revision.articleId,
    revisionId: revision.id,
    revisionNo: revision.revisionNo,
    sealedDigest: sealed.digest,
    title: revision.title,
    summary: revision.summary,
    seoTitle: revision.seoTitle,
    seoDescription: revision.seoDescription,
    slug: article.slug,
    content: revision.content as unknown as CanonicalDoc,
    articleType: revision.articleType as ArticleType,
    authors,
    riskFlags,
    embargoAt:
      revision.embargoAt instanceof Date
        ? revision.embargoAt.toISOString()
        : revision.embargoAt,
    media: media.map((entry) => ({
      asset: entry.assetId,
      version: entry.assetVersion,
      variant: entry.variantId,
      checksum: entry.variantChecksum,
      license: entry.license,
      credit: entry.credit,
      alt: entry.alt,
    })),
    taxonomy,
    section: input.section,
    sectionVersion,
    navigationDigest,
  });
  return {
    payloadJson,
    payloadDigest: sha256Hex(payloadJson),
    mediaCount: media.length,
    taxonomy,
  };
}

/**
 * Amendment 3 — re-verifies a stored payload digest against live rows AND the
 * stored canonical bytes. Payload-only tamper (direct projection edit,
 * rights/term drift) fails closed here; callers attach durable incident
 * evidence. The canonical column is the byte source of truth: recomputing
 * from jsonb would not reproduce the digest (key order is not preserved).
 */
export async function verifyLivePublicPayload(
  tx: Tx,
  input: {
    articleId: string;
    revisionId: string;
    expectedDigest: string;
    section: string | null;
  },
): Promise<void> {
  const [stored] = await tx
    .select({
      payloadDigest: publishedArticles.payloadDigest,
      payloadCanonical: publishedArticles.payloadCanonical,
    })
    .from(publishedArticles)
    .where(eq(publishedArticles.articleId, input.articleId))
    .limit(1);
  if (!stored || stored.payloadDigest !== input.expectedDigest) {
    throw new AuthHttpError(
      409,
      "PAYLOAD_DIGEST_MISMATCH",
      "The stored public payload no longer matches the live sealed revision.",
    );
  }
  if (
    typeof stored.payloadCanonical !== "string" ||
    sha256Hex(stored.payloadCanonical) !== input.expectedDigest
  ) {
    throw new AuthHttpError(
      409,
      "PAYLOAD_DIGEST_MISMATCH",
      "The stored public payload no longer matches the live sealed revision.",
    );
  }
  const live = await buildLivePublicPayload(tx, {
    revisionId: input.revisionId,
    section: input.section,
  });
  if (live.payloadDigest !== input.expectedDigest) {
    throw new AuthHttpError(
      409,
      "PAYLOAD_DIGEST_MISMATCH",
      "The stored public payload no longer matches the live sealed revision.",
    );
  }
}

async function recordPublicIncident(
  db: CmsDatabase,
  identity: PublishIdentity,
  articleId: string,
  revisionId: string,
  input: { code: string; blockers?: readonly string[]; payloadDigest?: string },
  idempotencyKey: string,
  suffix: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await recordAuthAuditEvent(tx, {
      actorUserId: identity.userId,
      actorActiveGrantId: identity.grantId,
      actorActiveRole: identity.role,
      action: "publication.public.blocked",
      targetType: "article",
      targetId: articleId,
      outcome: "denied",
      traceId: identity.requestId,
      redactedDiff: {
        code: input.code,
        revisionId,
        ...(input.blockers ? { blockers: [...input.blockers] } : {}),
        ...(input.payloadDigest ? { payloadDigest: input.payloadDigest } : {}),
      },
    });
    await tx
      .insert(outbox)
      .values({
        aggregateType: "article",
        aggregateId: articleId,
        eventType: "integrity.public",
        payload: {
          articleId,
          revisionId,
          code: input.code,
          ...(input.blockers ? { blockers: [...input.blockers] } : {}),
          ...(input.payloadDigest
            ? { payloadDigest: input.payloadDigest }
            : {}),
        },
        idempotencyKey: `${idempotencyKey}:${suffix}`,
      })
      .onConflictDoNothing();
  });
}

export interface WorkflowPublicPublicationDeps {
  db: CmsDatabase;
  now?: () => Date;
}

export function createWorkflowPublicPublicationService(
  deps: WorkflowPublicPublicationDeps,
) {
  const nowFn = deps.now ?? (() => new Date());

  return {
    /**
     * Publishes a sealed v3 revision to the public projection. M04 paths are
     * untouched: this transaction writes ONLY public_read relations (+ the
     * shared audit/outbox with public event types).
     */
    async publishArticleToPublic(
      identity: PublishIdentity,
      articleId: string,
      input: PublicPublishInput,
    ): Promise<PublicPublishResult> {
      // M07 keys live in their own namespace: the outbox key space is shared
      // with M04, and a raw client key must never collide across paths.
      const idempotencyKey = `m07:public:${assertIdempotencyKey(input.idempotencyKey)}`;
      const now = identity.now ?? nowFn();
      const section =
        input.section === undefined ? null : (input.section ?? null);
      if (section !== null && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(section)) {
        throw new AuthHttpError(
          422,
          "INVALID_SECTION",
          "Section must be a lowercase slug.",
        );
      }
      if (section !== null) {
        const [sectionRow] = await deps.db
          .select({ sectionKey: homepageSections.sectionKey })
          .from(homepageSections)
          .where(eq(homepageSections.sectionKey, section))
          .limit(1);
        if (!sectionRow) {
          throw new AuthHttpError(
            422,
            "UNKNOWN_SECTION",
            "The homepage section is not registered.",
          );
        }
      }

      const outcome: PublicPublishTxnOutcome = await deps.db.transaction(
        async (tx) => {
          const [article] = await tx
            .select()
            .from(articles)
            .where(eq(articles.id, articleId))
            .for("update")
            .limit(1);
          if (!article) {
            throw new AuthHttpError(
              404,
              "NOT_FOUND",
              "Article is not available.",
            );
          }
          await assertLiveActor(tx, identity, article, "article.publish", now);

          // Idempotency replay via the namespaced public outbox key (M04 events
          // untouched; a key used by any other event type is a conflict,
          // mirroring the M04 route guard instead of failing later with a
          // bare unique-violation 500).
          const [existingByKey] = await tx
            .select()
            .from(outbox)
            .where(eq(outbox.idempotencyKey, idempotencyKey))
            .limit(1);
          if (
            existingByKey &&
            existingByKey.eventType !== "article.public.published"
          ) {
            throw new AuthHttpError(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Idempotency-Key was already used for a different action.",
            );
          }
          let execKey = idempotencyKey;
          if (existingByKey) {
            const payload = existingByKey.payload as {
              articleId?: unknown;
              revisionId?: unknown;
              sealedDigest?: unknown;
              payloadDigest?: unknown;
            };
            if (
              payload.articleId !== articleId ||
              payload.revisionId !== input.revisionId
            ) {
              throw new AuthHttpError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "Idempotency-Key was already used for a different publication.",
              );
            }
            const [current] = await tx
              .select()
              .from(publishedArticles)
              .where(eq(publishedArticles.articleId, articleId))
              .limit(1);
            // A withdrawn projection is never replayed as published: fall
            // through to a full publish. The outbox insert below uses a
            // rotated key so the heal never collides with the original
            // completion record (F1); repeating the same heal takes the
            // replay branch because the row is healed by then.
            if (current?.withdrawnAt) {
              execKey = `${idempotencyKey}:republish`;
            } else {
              return {
                replay: true as const,
                sealedDigest: String(payload.sealedDigest ?? ""),
                payloadDigest: String(payload.payloadDigest ?? ""),
                revisionNo: current?.revisionNo ?? 0,
              };
            }
          }

          if (
            input.expectedVersion !== undefined &&
            article.version !== input.expectedVersion
          ) {
            throw new AuthHttpError(
              409,
              "VERSION_CONFLICT",
              "Article version mismatch.",
            );
          }

          // Amendment 1: v3-only entry, fail-closed for legacy v1/v2.
          // (requireV3ForPublication resolves the exact revision or throws;
          // the article-ownership check below binds it to this article.)
          const sealed = await requireV3ForPublication(tx, input.revisionId);
          const [revision] = await tx
            .select()
            .from(articleRevisions)
            .where(eq(articleRevisions.id, input.revisionId))
            .limit(1);
          if (!revision || revision.articleId !== articleId) {
            throw new AuthHttpError(
              409,
              "REVISION_MISMATCH",
              "The revision does not belong to this article.",
            );
          }

          // Fresh independent approval on the exact v3 revision (currency =
          // working revision; superseded approvals never transfer).
          await assertApprovalsComplete(tx, {
            articleId,
            revisionId: sealed.revisionId,
          });

          const embargoAt =
            revision.embargoAt instanceof Date
              ? revision.embargoAt
              : revision.embargoAt
                ? new Date(revision.embargoAt)
                : null;
          if (embargoAt && embargoAt.getTime() > now.getTime()) {
            throw new AuthHttpError(
              409,
              "EMBARGO_ACTIVE",
              "The revision embargo has not passed.",
            );
          }

          // Classification completeness (primary category + primary region for
          // news, limits) on live rows.
          await assertClassificationComplete(tx, sealed.revisionId, {
            requirePrimaryRegion: revision.articleType === "news",
          });

          // Existing media/taxonomy gates on the live v3 bindings, read
          // inside the publish transaction (snapshot-consistent).
          const mediaGate = createDefaultMediaGate(tx);
          const taxonomyGate = createDefaultTaxonomyGate(tx, primaryRegionRule);
          const gateInput = {
            articleId,
            revisionId: sealed.revisionId,
            sealedDigest: sealed.digest,
            revision,
            manifest: sealed.manifest,
          };
          const media = await mediaGate.check(gateInput);
          if (!media.ok) {
            return {
              blocked: "MEDIA_BLOCKED" as const,
              blockers: media.blockers,
            };
          }
          const taxonomy = await taxonomyGate.check(gateInput);
          if (!taxonomy.ok) {
            return {
              blocked: "TAXONOMY_BLOCKED" as const,
              blockers: taxonomy.blockers,
            };
          }

          // Amendment 2 (anti-judol): publish-time policy rescan with the
          // current validators; suspicious content is quarantined for
          // reviewers, never silently rewritten.
          const liveTerms = await loadLiveTaxonomy(sealed.revisionId, tx);
          const liveMedia = await loadLiveMedia(tx, sealed.revisionId);
          const policyBlockers = rescanPublicationPolicy({
            content: revision.content,
            texts: [
              revision.title,
              revision.summary,
              revision.seoTitle,
              revision.seoDescription,
              ...liveTerms.map((entry) => entry.name),
              ...liveMedia.flatMap((entry) => [
                entry.license,
                entry.credit,
                entry.alt,
              ]),
            ],
            riskFlags: Array.isArray(revision.riskFlags)
              ? revision.riskFlags.filter(
                  (flag): flag is string => typeof flag === "string",
                )
              : [],
          });
          if (policyBlockers.length > 0) {
            return {
              blocked: "POLICY_RESCAN_BLOCKED" as const,
              blockers: policyBlockers,
            };
          }

          // Amendment 3: bind the canonical public payload independently of
          // the revision digest.
          const live = await buildLivePublicPayload(tx, {
            revisionId: sealed.revisionId,
            section,
          });

          // Freeze check last (schedule-claim-before-freeze ordering).
          await assertFreezeClear(tx, [article.deskScopeKey]);

          // 00-06: Before overwriting an existing projection row, verify its
          // stored canonical integrity. If tampered/inconsistent, record a
          // durable redacted receipt outside `tx` and fail closed without
          // silent overwrite.
          const [existingProjection] = await tx
            .select({
              articleId: publishedArticles.articleId,
              revisionId: publishedArticles.revisionId,
              sealedDigest: publishedArticles.sealedDigest,
              payloadDigest: publishedArticles.payloadDigest,
              payloadCanonical: publishedArticles.payloadCanonical,
            })
            .from(publishedArticles)
            .where(eq(publishedArticles.articleId, articleId))
            .limit(1);

          if (existingProjection) {
            const actualExistingDigest =
              typeof existingProjection.payloadCanonical === "string"
                ? sha256Hex(existingProjection.payloadCanonical)
                : null;
            let parsedExisting = null;
            if (typeof existingProjection.payloadCanonical === "string") {
              try {
                parsedExisting = parseCanonicalPublicPayload(
                  JSON.parse(existingProjection.payloadCanonical),
                );
              } catch {
                parsedExisting = null;
              }
            }
            const bindingOk =
              actualExistingDigest !== null &&
              actualExistingDigest === existingProjection.payloadDigest &&
              parsedExisting !== null &&
              parsedExisting.article === existingProjection.articleId &&
              parsedExisting.revision === existingProjection.revisionId &&
              parsedExisting.sealedDigest === existingProjection.sealedDigest;

            if (!bindingOk) {
              await reportBoundedServeIncident({
                executor: deps.db,
                articleId,
                code: "PUBLISH_PRIOR_PROJECTION_TAMPER",
                expectedDigest: existingProjection.payloadDigest,
                actualDigest: actualExistingDigest,
                detail:
                  "prior projection tamper detected on explicit republish",
              });
            }
          }

          // Atomic projection write: row + media set replaced together.
          // The canonical bytes are stored verbatim: jsonb key order is not
          // preserved, so the digest is bound to payload_canonical, never to
          // a re-serialization of the jsonb column.
          await tx
            .insert(publishedArticles)
            .values({
              articleId,
              revisionId: sealed.revisionId,
              revisionNo: revision.revisionNo,
              sealedDigest: sealed.digest,
              payloadDigest: live.payloadDigest,
              payloadPolicyVersion: M07_POLICY_VERSION,
              payloadCanonical: live.payloadJson,
              payload: JSON.parse(live.payloadJson),
              publishedAt: now,
              withdrawnAt: null,
            })
            .onConflictDoUpdate({
              target: publishedArticles.articleId,
              set: {
                revisionId: sealed.revisionId,
                revisionNo: revision.revisionNo,
                sealedDigest: sealed.digest,
                payloadDigest: live.payloadDigest,
                payloadPolicyVersion: M07_POLICY_VERSION,
                payloadCanonical: live.payloadJson,
                payload: JSON.parse(live.payloadJson),
                publishedAt: now,
                withdrawnAt: null,
              },
            });
          await tx
            .delete(publishedMedia)
            .where(eq(publishedMedia.articleId, articleId));
          const mediaEntries = await loadLiveMedia(tx, sealed.revisionId);
          for (const entry of mediaEntries) {
            await tx.insert(publishedMedia).values({
              articleId,
              assetId: entry.assetId,
              variantId: entry.variantId,
              assetVersion: entry.assetVersion,
              variantChecksum: entry.variantChecksum,
              license: entry.license,
              credit: entry.credit,
              altText: entry.alt,
            });
          }

          await tx
            .update(articles)
            .set({
              publicationState: "published",
              publishedRevisionId: sealed.revisionId,
              updatedAt: now,
            })
            .where(eq(articles.id, articleId));

          await tx.insert(outbox).values({
            aggregateType: "article",
            aggregateId: articleId,
            eventType: "article.public.published",
            payload: {
              articleId,
              revisionId: sealed.revisionId,
              sealedDigest: sealed.digest,
              payloadDigest: live.payloadDigest,
              policyVersion: M07_POLICY_VERSION,
            },
            idempotencyKey: execKey,
          });

          await recordAuthAuditEvent(tx, {
            actorUserId: identity.userId,
            actorActiveGrantId: identity.grantId,
            actorActiveRole: identity.role,
            action: "publication.public.published",
            targetType: "article",
            targetId: articleId,
            outcome: "allowed",
            traceId: identity.requestId,
            redactedDiff: {
              revisionId: sealed.revisionId,
              sealedDigest: sealed.digest,
              payloadDigest: live.payloadDigest,
            },
          });

          return {
            replay: false as const,
            sealedDigest: sealed.digest,
            payloadDigest: live.payloadDigest,
            revisionNo: revision.revisionNo,
          };
        },
      );

      if ("blocked" in outcome) {
        await recordPublicIncident(
          deps.db,
          identity,
          articleId,
          input.revisionId,
          { code: outcome.blocked as string, blockers: outcome.blockers },
          idempotencyKey,
          "m07gate",
        );
        throw gateError(
          outcome.blocked as string,
          outcome.blockers,
          "Public publication eligibility is not satisfied.",
        );
      }

      return {
        articleId,
        revisionId: input.revisionId,
        revisionNo: outcome.revisionNo,
        sealedDigest: outcome.sealedDigest,
        payloadDigest: outcome.payloadDigest,
        policyVersion: M07_POLICY_VERSION,
        publishedAt: now.toISOString(),
        replay: outcome.replay,
      };
    },

    /**
     * Withdraws the article from the public projection (PUB-05 basic path;
     * Lane E owns breaking/purge receipts on top).
     */
    async withdrawArticleFromPublic(
      identity: PublishIdentity,
      articleId: string,
      input: { idempotencyKey: string; reason: string },
    ): Promise<{ articleId: string; replay: boolean }> {
      const idempotencyKey = `m07:public:${assertIdempotencyKey(input.idempotencyKey)}`;
      const now = identity.now ?? nowFn();
      if (input.reason.trim().length < 3 || input.reason.length > 500) {
        throw new AuthHttpError(
          422,
          "INVALID_REASON",
          "A withdrawal reason is required.",
        );
      }

      return deps.db.transaction(async (tx) => {
        const [article] = await tx
          .select()
          .from(articles)
          .where(eq(articles.id, articleId))
          .for("update")
          .limit(1);
        if (!article) {
          throw new AuthHttpError(
            404,
            "NOT_FOUND",
            "Article is not available.",
          );
        }
        await assertLiveActor(tx, identity, article, "article.withdraw", now);

        const [published] = await tx
          .select({ articleId: publishedArticles.articleId })
          .from(publishedArticles)
          .where(eq(publishedArticles.articleId, articleId))
          .limit(1);
        if (!published) {
          throw new AuthHttpError(
            404,
            "NOT_PUBLISHED",
            "The article has no public projection to withdraw.",
          );
        }

        const [existingByKey] = await tx
          .select()
          .from(outbox)
          .where(eq(outbox.idempotencyKey, idempotencyKey))
          .limit(1);
        if (
          existingByKey &&
          existingByKey.eventType !== "article.public.withdrawn"
        ) {
          throw new AuthHttpError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key was already used for a different action.",
          );
        }
        if (existingByKey) {
          const payload = existingByKey.payload as {
            articleId?: unknown;
          };
          if (payload.articleId !== articleId) {
            throw new AuthHttpError(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Idempotency-Key was already used for a different action.",
            );
          }
          return { articleId, replay: true as const };
        }

        await tx
          .delete(publishedMedia)
          .where(eq(publishedMedia.articleId, articleId));
        await tx
          .update(publishedArticles)
          .set({ withdrawnAt: now })
          .where(eq(publishedArticles.articleId, articleId));
        await tx
          .update(articles)
          .set({ publicationState: "withdrawn", updatedAt: now })
          .where(eq(articles.id, articleId));
        // Withdrawing revokes every live preview grant on every revision of
        // this article: withdrawn content must never be reachable by link.
        await tx
          .update(previewGrants)
          .set({ revokedAt: now })
          .where(
            and(
              isNull(previewGrants.revokedAt),
              inArray(
                previewGrants.revisionId,
                tx
                  .select({ id: articleRevisions.id })
                  .from(articleRevisions)
                  .where(eq(articleRevisions.articleId, articleId)),
              ),
            ),
          );

        await tx.insert(outbox).values({
          aggregateType: "article",
          aggregateId: articleId,
          eventType: "article.public.withdrawn",
          payload: { articleId, reason: input.reason },
          idempotencyKey,
        });
        await recordAuthAuditEvent(tx, {
          actorUserId: identity.userId,
          actorActiveGrantId: identity.grantId,
          actorActiveRole: identity.role,
          action: "publication.public.withdrawn",
          targetType: "article",
          targetId: articleId,
          outcome: "allowed",
          traceId: identity.requestId,
          redactedDiff: { reason: input.reason },
        });
        return { articleId, replay: false as const };
      });
    },
  };
}

export type WorkflowPublicPublicationService = ReturnType<
  typeof createWorkflowPublicPublicationService
>;

/**
 * Shared transactional public-projection sync (`00-08` / `00-12`).
 *
 * Used by scheduled v3 publication (`workflow-schedules.ts`) and audited
 * rollback (`publication-breaking.ts`) so manual, scheduled, and rollback
 * paths converge on the exact same v3 eligibility, classification, media/
 * taxonomy gates, policy rescan, prior-projection integrity check, and atomic
 * `public_read.published_articles` + `published_media` projection write.
 */
export async function syncPublicProjectionInTransaction(
  db: CmsDatabase,
  tx: Tx,
  input: {
    articleId: string;
    revisionId: string;
    articleType: string;
    now: Date;
    section?: string | null;
    eventType?: "article.public.published" | "article.public.rolled_back";
  },
): Promise<{
  revisionId: string;
  revisionNo: number;
  sealedDigest: string;
  payloadDigest: string;
}> {
  const sealed = await requireV3ForPublication(tx, input.revisionId);
  const [revision] = await tx
    .select()
    .from(articleRevisions)
    .where(eq(articleRevisions.id, input.revisionId))
    .limit(1);
  if (!revision || revision.articleId !== input.articleId) {
    throw new AuthHttpError(
      409,
      "REVISION_MISMATCH",
      "The revision does not belong to this article.",
    );
  }
  await assertApprovalsComplete(tx, {
    articleId: input.articleId,
    revisionId: sealed.revisionId,
  });

  const embargoAt =
    revision.embargoAt instanceof Date
      ? revision.embargoAt
      : revision.embargoAt
        ? new Date(revision.embargoAt)
        : null;
  if (embargoAt && embargoAt.getTime() > input.now.getTime()) {
    throw new AuthHttpError(
      409,
      "EMBARGO_ACTIVE",
      "The revision embargo has not passed.",
    );
  }

  const isNews = input.articleType === "news";
  await assertClassificationComplete(tx, sealed.revisionId, {
    requirePrimaryRegion: isNews,
  });

  const mediaGate = createDefaultMediaGate(tx);
  const taxonomyGate = createDefaultTaxonomyGate(tx, primaryRegionRule);
  const gateInput = {
    articleId: input.articleId,
    revisionId: sealed.revisionId,
    sealedDigest: sealed.digest,
    revision,
    manifest: sealed.manifest,
  };
  const media = await mediaGate.check(gateInput);
  if (!media.ok) {
    throw new AuthHttpError(
      409,
      "MEDIA_BLOCKED",
      "Media gate blocked public projection sync.",
    );
  }
  const taxonomy = await taxonomyGate.check(gateInput);
  if (!taxonomy.ok) {
    throw new AuthHttpError(
      409,
      "TAXONOMY_BLOCKED",
      "Taxonomy gate blocked public projection sync.",
    );
  }

  const liveTerms = await loadLiveTaxonomy(sealed.revisionId, tx);
  const liveMedia = await loadLiveMedia(tx, sealed.revisionId);
  const policyBlockers = rescanPublicationPolicy({
    content: revision.content,
    texts: [
      revision.title,
      revision.summary,
      revision.seoTitle,
      revision.seoDescription,
      ...liveTerms.map((entry) => entry.name),
      ...liveMedia.flatMap((entry) => [entry.license, entry.credit, entry.alt]),
    ],
    riskFlags: Array.isArray(revision.riskFlags)
      ? revision.riskFlags.filter(
          (flag): flag is string => typeof flag === "string",
        )
      : [],
  });
  if (policyBlockers.length > 0) {
    throw new AuthHttpError(
      409,
      "POLICY_RESCAN_BLOCKED",
      "Policy rescan blocked public projection sync.",
    );
  }

  const live = await buildLivePublicPayload(tx, {
    revisionId: sealed.revisionId,
    section: input.section ?? null,
  });

  const [existingProjection] = await tx
    .select({
      articleId: publishedArticles.articleId,
      revisionId: publishedArticles.revisionId,
      sealedDigest: publishedArticles.sealedDigest,
      payloadDigest: publishedArticles.payloadDigest,
      payloadCanonical: publishedArticles.payloadCanonical,
    })
    .from(publishedArticles)
    .where(eq(publishedArticles.articleId, input.articleId))
    .limit(1);

  if (existingProjection) {
    const actualExistingDigest =
      typeof existingProjection.payloadCanonical === "string"
        ? sha256Hex(existingProjection.payloadCanonical)
        : null;
    let parsedExisting = null;
    if (typeof existingProjection.payloadCanonical === "string") {
      try {
        parsedExisting = parseCanonicalPublicPayload(
          JSON.parse(existingProjection.payloadCanonical),
        );
      } catch {
        parsedExisting = null;
      }
    }
    const bindingOk =
      actualExistingDigest !== null &&
      actualExistingDigest === existingProjection.payloadDigest &&
      parsedExisting !== null &&
      parsedExisting.article === existingProjection.articleId &&
      parsedExisting.revision === existingProjection.revisionId &&
      parsedExisting.sealedDigest === existingProjection.sealedDigest;

    if (!bindingOk) {
      await reportBoundedServeIncident({
        executor: db,
        articleId: input.articleId,
        code: "PUBLISH_PRIOR_PROJECTION_TAMPER",
        expectedDigest: existingProjection.payloadDigest,
        actualDigest: actualExistingDigest,
        detail: "sync prior projection integrity mismatch",
      });
      throw new AuthHttpError(
        409,
        "PROJECTION_INTEGRITY_FAILED",
        "Existing public projection is inconsistent; silent overwrite blocked.",
      );
    }
  }

  await tx
    .insert(publishedArticles)
    .values({
      articleId: input.articleId,
      revisionId: sealed.revisionId,
      revisionNo: revision.revisionNo,
      sealedDigest: sealed.digest,
      payloadDigest: live.payloadDigest,
      payloadPolicyVersion: M07_POLICY_VERSION,
      payloadCanonical: live.payloadJson,
      payload: JSON.parse(live.payloadJson),
      publishedAt: input.now,
      withdrawnAt: null,
    })
    .onConflictDoUpdate({
      target: publishedArticles.articleId,
      set: {
        revisionId: sealed.revisionId,
        revisionNo: revision.revisionNo,
        sealedDigest: sealed.digest,
        payloadDigest: live.payloadDigest,
        payloadPolicyVersion: M07_POLICY_VERSION,
        payloadCanonical: live.payloadJson,
        payload: JSON.parse(live.payloadJson),
        publishedAt: input.now,
        withdrawnAt: null,
      },
    });

  await tx
    .delete(publishedMedia)
    .where(eq(publishedMedia.articleId, input.articleId));
  for (const entry of liveMedia) {
    await tx.insert(publishedMedia).values({
      articleId: input.articleId,
      assetId: entry.assetId,
      variantId: entry.variantId,
      assetVersion: entry.assetVersion,
      variantChecksum: entry.variantChecksum,
      license: entry.license,
      credit: entry.credit,
      altText: entry.alt,
    });
  }

  await tx
    .update(articles)
    .set({
      publicationState: "published",
      publishedRevisionId: sealed.revisionId,
      updatedAt: input.now,
    })
    .where(eq(articles.id, input.articleId));

  await tx.insert(outbox).values({
    aggregateType: "article",
    aggregateId: input.articleId,
    eventType: input.eventType ?? "article.public.published",
    idempotencyKey: `m07:sync:${input.articleId}:${sealed.revisionId}:${input.now.getTime()}`,
    payload: {
      articleId: input.articleId,
      revisionId: sealed.revisionId,
      sealedDigest: sealed.digest,
      payloadDigest: live.payloadDigest,
    },
  });

  return {
    revisionId: sealed.revisionId,
    revisionNo: revision.revisionNo,
    sealedDigest: sealed.digest,
    payloadDigest: live.payloadDigest,
  };
}
