import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import {
  parseCanonicalPublicPayload,
  type CanonicalPublicPayload,
  type PublicPayloadAuthor,
  type PublicPayloadLayout,
  type PublicPayloadMedia,
  type PublicPayloadSeo,
  type PublicPayloadTaxonomy,
} from "@ibb/domain";
import { reportBoundedServeIncident } from "./serve-incidents.js";

/**
 * M07 Lane F — public delivery reads (contract §5, §6, §9).
 *
 * These helpers are the read side of the public path: they resolve ONLY
 * approved `public_read` projection rows plus the single private lookup the
 * variant gateway is allowed to make (`media_variants` readiness/bytes key).
 * There is deliberately no session, grant, or object-scope check here — the
 * caller IS the unauthenticated public route, and the projection row already
 * encodes publication. Anything missing, withdrawn, unpublished, or
 * inconsistent resolves to `null` so the route can answer one indistinguishable
 * 404 (no reason codes, no existence oracle).
 *
 * F01 serve-time integrity: the ONLY bytes ever served are parsed from the
 * verified `payload_canonical` column — never from the `payload` jsonb
 * column, which is a write-path convenience copy. Verification is threefold:
 * the stored canonical bytes must hash to the stored digest, must parse as
 * the exact versioned canonical schema, and must carry the row's own
 * article/revision/sealed binding. A mismatch is out-of-band tamper: the
 * resolver fails closed to `null` AND records a redacted incident through
 * the narrow `report_serve_incident` function (identifiers and digests only,
 * never content). The function is SECURITY DEFINER, so readers hold no table
 * write privileges. Reporting is best-effort: the read path never throws —
 * the 404 stands on its own even if reporting fails.
 *
 * Storage is never touched here; variant bytes flow through the gateway route
 * with the `variants` capability only (contract §6).
 */

type SqlExecutor = Pick<CmsDatabase, "execute">;

export interface PublishedArticleDto {
  articleId: string;
  revisionId: string;
  revisionNo: number;
  sealedDigest: string;
  payloadDigest: string | null;
  payloadPolicyVersion: string | null;
  title: string;
  summary: string;
  seo: PublicPayloadSeo;
  slug: string;
  urlPath: string;
  content: CanonicalPublicPayload["content"];
  articleType: CanonicalPublicPayload["articleType"];
  authors: PublicPayloadAuthor[];
  riskFlags: string[];
  embargoAt: string | null;
  publishedAt: string;
  media: PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
  layout: PublicPayloadLayout;
}

export interface PublishedSectionDto {
  sectionKey: string;
  title: string;
  querySpec: Record<string, unknown>;
  manualPicks: unknown[];
  version: number;
  updatedAt: string;
}

export interface PublishedVariant {
  storageKey: string;
  mime: string;
  /** Checksum bound in the projection row (also the immutable ETag identity). */
  checksum: string;
}

interface PublishedArticleRow {
  article_id: string;
  revision_id: string;
  revision_no: string | number;
  sealed_digest: string;
  payload_digest: string | null;
  payload_policy_version: string | null;
  payload_canonical: string | null;
  published_at: Date | string;
  withdrawn_at: Date | string | null;
}

interface PublishedVariantRow {
  article_id: string;
  payload_digest: string | null;
  payload_canonical: string | null;
  variant_checksum: string;
  variant_asset: string | null;
  variant_state: string | null;
  variant_row_checksum: string | null;
  storage_key: string | null;
  mime: string | null;
}

interface PublishedSectionRow {
  section_key: string;
  title: string;
  query_spec: unknown;
  manual_picks: unknown;
  version: string | number;
  updated_at: Date | string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

/**
 * Narrow incident report: identifiers and digests only, never content. The
 * `report_serve_incident` function is SECURITY DEFINER owned by
 * projection_owner; readers hold EXECUTE and no table writes. Best-effort by
 * design — a reporting failure must never turn a closed 404 into a 500.
 */
async function reportServeIncident(
  executor: SqlExecutor,
  articleId: string | null,
  code: string,
  expectedDigest: string | null,
  actualDigest: string | null,
): Promise<void> {
  await reportBoundedServeIncident({
    executor,
    articleId,
    code,
    expectedDigest,
    actualDigest,
  });
}

/**
 * Verifies one stored projection row against its own digest binding and
 * parses the exact bytes to serve. Returns the verified payload, or `null`
 * (reporting a redacted incident first) for any integrity failure.
 */
async function verifyStoredRow(
  executor: SqlExecutor,
  row: PublishedArticleRow,
  incidentScope: string,
): Promise<CanonicalPublicPayload | null> {
  if (typeof row.payload_canonical !== "string") {
    await reportServeIncident(
      executor,
      row.article_id,
      `${incidentScope}_MISSING_CANONICAL`,
      row.payload_digest,
      null,
    );
    return null;
  }
  const actualDigest = sha256Hex(row.payload_canonical);
  if (actualDigest !== row.payload_digest) {
    await reportServeIncident(
      executor,
      row.article_id,
      `${incidentScope}_DIGEST_MISMATCH`,
      row.payload_digest,
      actualDigest,
    );
    return null;
  }
  let payload: CanonicalPublicPayload | null;
  try {
    payload = parseCanonicalPublicPayload(JSON.parse(row.payload_canonical));
  } catch {
    payload = null;
  }
  if (!payload) {
    await reportServeIncident(
      executor,
      row.article_id,
      `${incidentScope}_PAYLOAD_SHAPE`,
      row.payload_digest,
      actualDigest,
    );
    return null;
  }
  // The stored binding must still describe this exact article/revision; drift
  // is an integrity failure owned by Lane A/E, never something to serve.
  if (
    payload.article !== row.article_id ||
    payload.revision !== row.revision_id ||
    payload.sealedDigest !== row.sealed_digest
  ) {
    await reportServeIncident(
      executor,
      row.article_id,
      `${incidentScope}_BINDING_MISMATCH`,
      row.payload_digest,
      actualDigest,
    );
    return null;
  }
  return payload;
}

/**
 * Resolves the public article projection. Returns `null` for a missing row, a
 * withdrawn row, or a row whose payload/binding is inconsistent — callers must
 * answer an identical 404 in every case.
 */
export async function resolvePublishedArticle(
  executor: SqlExecutor,
  articleId: string,
): Promise<PublishedArticleDto | null> {
  const result = await executor.execute(sql`
    SELECT article_id, revision_id, revision_no, sealed_digest,
           payload_digest, payload_policy_version, payload_canonical,
           published_at, withdrawn_at
      FROM public_read.published_articles
     WHERE article_id = ${articleId}::uuid
  `);
  const row = (result.rows as unknown as PublishedArticleRow[])[0];
  if (!row || row.withdrawn_at !== null) return null;
  const payload = await verifyStoredRow(executor, row, "SERVE");
  if (!payload) return null;
  if (
    payload.embargoAt !== null &&
    new Date(payload.embargoAt).getTime() > Date.now()
  ) {
    return null;
  }

  return {
    articleId: row.article_id,
    revisionId: row.revision_id,
    revisionNo: Number(row.revision_no),
    sealedDigest: row.sealed_digest,
    payloadDigest: row.payload_digest,
    payloadPolicyVersion: row.payload_policy_version,
    title: payload.title,
    summary: payload.summary,
    seo: payload.seo,
    slug: payload.slug,
    urlPath: payload.urlPath,
    content: payload.content,
    articleType: payload.articleType,
    authors: payload.authors,
    riskFlags: payload.riskFlags,
    embargoAt: payload.embargoAt,
    publishedAt: iso(row.published_at),
    media: payload.media,
    taxonomy: payload.taxonomy,
    section: payload.section,
    layout: payload.layout,
  };
}

/**
 * Resolves one servable variant for the public media gateway.
 *
 * Eligibility is entirely server-side: the projection row (`published_media`)
 * must belong to a live, non-withdrawn article whose own payload digest still
 * verifies, AND the underlying `media_variants` row must still be `ready`,
 * belong to the same asset, and carry the exact checksum bound at publish.
 * Any mismatch returns `null` so tampered projection rows can never swap
 * bytes.
 */
export async function resolvePublishedVariant(
  executor: SqlExecutor,
  assetId: string,
  variantId: string,
): Promise<PublishedVariant | null> {
  const result = await executor.execute(sql`
    SELECT pm.article_id,
           pa.payload_digest,
           pa.payload_canonical,
           pm.variant_checksum,
           v.asset_id AS variant_asset,
           v.state AS variant_state,
           v.checksum AS variant_row_checksum,
           v.storage_key,
           v.mime
      FROM public_read.published_media pm
      JOIN public_read.published_articles pa ON pa.article_id = pm.article_id
      LEFT JOIN private_core.media_variants v ON v.id = pm.variant_id
     WHERE pm.asset_id = ${assetId}::uuid
       AND pm.variant_id = ${variantId}::uuid
       AND pa.withdrawn_at IS NULL
     LIMIT 1
  `);
  const row = (result.rows as unknown as PublishedVariantRow[])[0];
  if (!row || !row.storage_key || !row.mime) return null;
  // The owning article's own stored integrity must hold before any byte is
  // considered servable: a tampered article projection poisons its media.
  if (typeof row.payload_canonical !== "string") {
    await reportServeIncident(
      executor,
      row.article_id,
      "MEDIA_ARTICLE_MISSING_CANONICAL",
      row.payload_digest,
      null,
    );
    return null;
  }
  const articleDigest = sha256Hex(row.payload_canonical);
  if (articleDigest !== row.payload_digest) {
    await reportServeIncident(
      executor,
      row.article_id,
      "MEDIA_ARTICLE_DIGEST_MISMATCH",
      row.payload_digest,
      articleDigest,
    );
    return null;
  }
  if (row.variant_state !== "ready") return null;
  if (row.variant_asset !== assetId) return null;
  // The projection checksum and the immutable variant checksum must agree;
  // a mismatched row is not a cache-bustable variant, it is a 404.
  if (row.variant_row_checksum === null) return null;
  if (
    row.variant_row_checksum.toLowerCase() !==
    row.variant_checksum.toLowerCase()
  ) {
    return null;
  }
  return {
    storageKey: row.storage_key,
    mime: row.mime,
    checksum: row.variant_checksum.toLowerCase(),
  };
}

/** Resolves one fixed-shell homepage section row, or `null` when absent. */
export async function resolvePublishedSection(
  executor: SqlExecutor,
  sectionKey: string,
): Promise<PublishedSectionDto | null> {
  const result = await executor.execute(sql`
    SELECT section_key, title, query_spec, manual_picks, version, updated_at
      FROM public_read.homepage_sections
     WHERE section_key = ${sectionKey}
  `);
  const row = (result.rows as unknown as PublishedSectionRow[])[0];
  if (!row) return null;
  return {
    sectionKey: row.section_key,
    title: row.title,
    querySpec: isRecord(row.query_spec) ? row.query_spec : {},
    manualPicks: Array.isArray(row.manual_picks) ? row.manual_picks : [],
    version: Number(row.version),
    updatedAt: iso(row.updated_at),
  };
}

export type FeedCurationMode = "manual" | "automatic" | "hybrid";

export interface FeedArticleDto {
  articleId: string;
  title: string;
  summary: string;
  publishedAt: string;
  urlPath: string;
  categorySlug: string;
  regionSlug: string | null;
  tagSlugs: string[];
  media: {
    asset: string;
    variant: string;
    checksum: string;
    license: string;
    credit: string;
    alt: string;
  } | null;
}

export interface SectionFeedDto {
  sectionKey: string;
  title: string;
  version: number;
  mode: FeedCurationMode;
  articles: FeedArticleDto[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readFeedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Resolves the servable feed for one homepage section.
 *
 * `publicExecutor` (portal_reader) reads ONLY `public_read` relations;
 * `privateExecutor` (cms_runtime) is used for exactly one narrow lookup —
 * the curation queue mode for the section's desk scope. Queue content never
 * leaves this function; only the mode string does.
 *
 * Inclusion is approval-state-first: only live, non-withdrawn projection
 * rows whose stored digest verifies AND whose bound section matches are
 * listed. Anything else (missing row, withdrawn, tampered bytes, unparsable
 * payload, cross-section leakage, malformed picks) is skipped — and stored
 * tamper is reported as a redacted incident. Unapproved revisions are never
 * in the projection, so they can never appear here.
 *
 * Mode semantics (contract §5): manual serves explicit picks only, automatic
 * serves taxonomy matches only, hybrid serves picks first then fills from
 * matches. No queue row for the desk scope means hybrid.
 */
export interface FeedCursor {
  publishedAt: string;
  articleId: string;
}

export interface SectionFeedOptions {
  cursor?: FeedCursor | null;
  limit?: number;
}

export async function resolveSectionFeed(
  publicExecutor: SqlExecutor,
  privateExecutor: SqlExecutor,
  sectionKey: string,
  options: SectionFeedOptions = {},
): Promise<(SectionFeedDto & { nextCursor?: FeedCursor | null }) | null> {
  const section = await resolvePublishedSection(publicExecutor, sectionKey);
  if (!section) return null;

  const querySpec = section.querySpec;
  const deskScopeKey =
    typeof querySpec.deskScopeKey === "string" &&
    querySpec.deskScopeKey.length > 0
      ? querySpec.deskScopeKey
      : null;
  let mode: FeedCurationMode = "hybrid";
  if (deskScopeKey !== null) {
    const queueResult = await privateExecutor.execute(sql`
      SELECT mode FROM private_core.curation_queues
       WHERE desk_scope_key = ${deskScopeKey}
       ORDER BY updated_at DESC
       LIMIT 1
    `);
    const queueRow = (
      queueResult.rows as unknown as Array<{ mode: string }>
    )[0];
    if (
      queueRow &&
      (queueRow.mode === "manual" ||
        queueRow.mode === "automatic" ||
        queueRow.mode === "hybrid")
    ) {
      mode = queueRow.mode;
    }
  }

  const picks = readFeedStringArray(section.manualPicks).filter((entry) =>
    UUID_PATTERN.test(entry),
  );
  const limitRaw =
    typeof options.limit === "number"
      ? options.limit
      : typeof querySpec.limit === "number"
        ? querySpec.limit
        : Number.NaN;
  const limit = Number.isFinite(limitRaw)
    ? Math.min(50, Math.max(1, Math.floor(limitRaw)))
    : 20;

  const articles: FeedArticleDto[] = [];
  const seenIds = new Set<string>();
  const cursor = options.cursor ?? null;

  if (mode !== "automatic" && cursor === null) {
    for (const pick of picks.slice(0, 50)) {
      if (seenIds.has(pick)) continue;
      const dto = await resolveFeedArticle(publicExecutor, sectionKey, pick);
      if (dto) {
        seenIds.add(pick);
        articles.push(dto);
      }
    }
  }

  let nextCursor: FeedCursor | null = null;
  if (mode !== "manual") {
    const categorySlug =
      typeof querySpec.categorySlug === "string"
        ? querySpec.categorySlug
        : null;
    const regionSlug =
      typeof querySpec.regionSlug === "string" ? querySpec.regionSlug : null;
    const tagSlugs = readFeedStringArray(querySpec.tagSlugs);
    const targetCount = Math.max(limit, articles.length);
    const needed = Math.max(0, targetCount - articles.length);
    if (needed > 0) {
      const autoResult = await queryVerifiedFeedMatches(publicExecutor, {
        sectionKey,
        categorySlug,
        regionSlug,
        tagSlugs,
        limit: needed,
        excludeIds: seenIds,
        cursor,
      });
      for (const dto of autoResult.items) {
        if (!seenIds.has(dto.articleId)) {
          seenIds.add(dto.articleId);
          articles.push(dto);
        }
      }
      nextCursor = autoResult.nextCursor;
    }
  }

  return {
    sectionKey: section.sectionKey,
    title: section.title,
    version: section.version,
    mode,
    articles,
    nextCursor,
  };
}

/**
 * Bounded keyset-paginated scan (`00-07`):
 * - Orders deterministically by `published_at DESC, article_id DESC`.
 * - Verifies every candidate via `verifyStoredRow` (`payload_canonical`)
 *   and checks membership/taxonomy/embargo from the verified canonical
 *   payload, NEVER trusting convenience `payload` JSONB.
 * - Invalid/tampered rows are skipped without displacing valid results.
 */
async function queryVerifiedFeedMatches(
  executor: SqlExecutor,
  input: {
    sectionKey: string;
    categorySlug: string | null;
    regionSlug: string | null;
    tagSlugs: string[];
    limit: number;
    excludeIds: Set<string>;
    cursor: FeedCursor | null;
  },
): Promise<{ items: FeedArticleDto[]; nextCursor: FeedCursor | null }> {
  const collected: FeedArticleDto[] = [];
  let scanCursor = input.cursor;
  const batchSize = Math.min(200, Math.max(50, input.limit * 4));
  let hasMore = false;

  for (let page = 0; page < 20 && collected.length < input.limit; page++) {
    const cursorClause =
      scanCursor &&
      UUID_PATTERN.test(scanCursor.articleId) &&
      !Number.isNaN(Date.parse(scanCursor.publishedAt))
        ? sql`AND (published_at, article_id) < (${scanCursor.publishedAt}::timestamptz, ${scanCursor.articleId}::uuid)`
        : sql``;

    const result = await executor.execute(sql`
      SELECT article_id, revision_id, sealed_digest,
             payload_digest, payload_canonical, published_at, withdrawn_at
        FROM public_read.published_articles
       WHERE withdrawn_at IS NULL
       ${cursorClause}
       ORDER BY published_at DESC, article_id DESC
       LIMIT ${batchSize}
    `);

    const rows = result.rows as unknown as PublishedArticleRow[];
    if (rows.length === 0) break;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      scanCursor = {
        publishedAt: iso(row.published_at),
        articleId: row.article_id,
      };
      if (input.excludeIds.has(row.article_id)) continue;

      const dto = await verifyAndBuildFeedDto(executor, input.sectionKey, row);
      if (!dto) continue;
      if (
        input.categorySlug !== null &&
        dto.categorySlug !== input.categorySlug
      ) {
        continue;
      }
      if (input.regionSlug !== null && dto.regionSlug !== input.regionSlug) {
        continue;
      }
      if (
        input.tagSlugs.length > 0 &&
        !input.tagSlugs.every((t) => dto.tagSlugs.includes(t))
      ) {
        continue;
      }

      collected.push(dto);
      if (collected.length >= input.limit) {
        hasMore = i < rows.length - 1 || rows.length === batchSize;
        break;
      }
    }

    if (collected.length >= input.limit) {
      break;
    }

    if (rows.length < batchSize) {
      hasMore = false;
      break;
    }
  }

  const last = collected[collected.length - 1];
  return {
    items: collected,
    nextCursor:
      hasMore && last
        ? { publishedAt: last.publishedAt, articleId: last.articleId }
        : null,
  };
}

/**
 * Single-article feed eligibility: stored-digest verification, schema parse,
 * embargo check, and bound-section match. Stored tamper is reported;
 * everything else is silently skipped so the feed never distinguishes reasons.
 */
async function resolveFeedArticle(
  executor: SqlExecutor,
  sectionKey: string,
  articleId: string,
): Promise<FeedArticleDto | null> {
  const result = await executor.execute(sql`
    SELECT article_id, revision_id, sealed_digest,
           payload_digest, payload_canonical, published_at, withdrawn_at
      FROM public_read.published_articles
     WHERE article_id = ${articleId}::uuid
  `);
  const row = (result.rows as unknown as PublishedArticleRow[])[0];
  if (!row || row.withdrawn_at !== null) return null;
  return verifyAndBuildFeedDto(executor, sectionKey, row);
}

async function verifyAndBuildFeedDto(
  executor: SqlExecutor,
  sectionKey: string,
  row: PublishedArticleRow,
): Promise<FeedArticleDto | null> {
  const payload = await verifyStoredRow(executor, row, "FEED");
  if (!payload || payload.section !== sectionKey) return null;
  if (
    payload.embargoAt !== null &&
    new Date(payload.embargoAt).getTime() > Date.now()
  ) {
    return null;
  }
  const primaryCategory =
    payload.taxonomy.categories.find((entry) => entry.primary) ??
    payload.taxonomy.categories[0];
  if (!primaryCategory) return null;
  const primaryRegion =
    payload.taxonomy.regions.find((entry) => entry.primary) ??
    payload.taxonomy.regions[0] ??
    null;
  const firstMedia = payload.media[0] ?? null;
  return {
    articleId: row.article_id,
    title: payload.title,
    summary: payload.summary,
    publishedAt: iso(row.published_at),
    urlPath: payload.urlPath,
    categorySlug: primaryCategory.slug,
    regionSlug: primaryRegion ? primaryRegion.slug : null,
    tagSlugs: payload.taxonomy.tags.map((entry) => entry.slug),
    media: firstMedia
      ? {
          asset: firstMedia.asset,
          variant: firstMedia.variant,
          checksum: firstMedia.checksum,
          license: firstMedia.license,
          credit: firstMedia.credit,
          alt: firstMedia.alt,
        }
      : null,
  };
}

/**
 * Byte-level bind for the gateway: the object fetched from the `variants`
 * capability must hash to the checksum the projection bound. Never serve bytes
 * that do not match (no silent repair, no cache poisoning under an immutable
 * header).
 */
export function verifyVariantChecksum(
  bytes: Uint8Array,
  checksum: string,
): boolean {
  const actual = createHash("sha256").update(bytes).digest("hex");
  return actual === checksum.toLowerCase();
}
