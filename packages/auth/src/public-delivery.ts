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
  try {
    await executor.execute(sql`
      SELECT public_read.report_serve_incident(
        ${articleId}::uuid, ${code}, ${expectedDigest}, ${actualDigest}
      )
    `);
  } catch {
    // Fail closed stands on its own; monitoring gaps are owned by jobs, not
    // by the request path.
  }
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
export async function resolveSectionFeed(
  publicExecutor: SqlExecutor,
  privateExecutor: SqlExecutor,
  sectionKey: string,
): Promise<SectionFeedDto | null> {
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
    typeof querySpec.limit === "number" ? querySpec.limit : Number.NaN;
  const limit = Number.isFinite(limitRaw)
    ? Math.min(50, Math.max(1, Math.floor(limitRaw)))
    : 20;

  const articleIds: string[] = [];
  if (mode !== "automatic") {
    for (const pick of picks.slice(0, 50)) {
      if (!articleIds.includes(pick)) articleIds.push(pick);
    }
  }
  if (mode !== "manual") {
    const categorySlug =
      typeof querySpec.categorySlug === "string"
        ? querySpec.categorySlug
        : null;
    const regionSlug =
      typeof querySpec.regionSlug === "string" ? querySpec.regionSlug : null;
    const tagSlugs = readFeedStringArray(querySpec.tagSlugs);
    const matched = await queryFeedMatches(publicExecutor, {
      sectionKey,
      categorySlug,
      regionSlug,
      tagSlugs,
      limit: Math.max(limit, 50),
    });
    for (const candidate of matched) {
      if (articleIds.length >= Math.max(limit, picks.length)) break;
      if (!articleIds.includes(candidate)) articleIds.push(candidate);
    }
  }

  const articles: FeedArticleDto[] = [];
  for (const articleId of articleIds) {
    const dto = await resolveFeedArticle(publicExecutor, sectionKey, articleId);
    if (dto) articles.push(dto);
  }
  return {
    sectionKey: section.sectionKey,
    title: section.title,
    version: section.version,
    mode,
    articles,
  };
}

async function queryFeedMatches(
  executor: SqlExecutor,
  input: {
    sectionKey: string;
    categorySlug: string | null;
    regionSlug: string | null;
    tagSlugs: string[];
    limit: number;
  },
): Promise<string[]> {
  const conditions: ReturnType<typeof sql>[] = [
    sql`withdrawn_at IS NULL`,
    sql`payload->>'section' = ${input.sectionKey}`,
  ];
  if (input.categorySlug !== null) {
    conditions.push(
      sql`payload->'taxonomy'->'categories' @> ${JSON.stringify([{ slug: input.categorySlug }])}::jsonb`,
    );
  }
  if (input.regionSlug !== null) {
    conditions.push(
      sql`payload->'taxonomy'->'regions' @> ${JSON.stringify([{ slug: input.regionSlug }])}::jsonb`,
    );
  }
  for (const tag of input.tagSlugs) {
    conditions.push(
      sql`payload->'taxonomy'->'tags' @> ${JSON.stringify([{ slug: tag }])}::jsonb`,
    );
  }
  const where = sql.join(conditions, sql` AND `);
  const result = await executor.execute(sql`
    SELECT article_id FROM public_read.published_articles
     WHERE ${where}
     ORDER BY published_at DESC
     LIMIT ${input.limit}
  `);
  return (result.rows as unknown as Array<{ article_id: string }>).map(
    (row) => row.article_id,
  );
}

/**
 * Single-article feed eligibility: stored-digest verification, schema parse,
 * and bound-section match. Stored tamper is reported; everything else is
 * silently skipped so the feed never distinguishes reasons.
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
  // Bound-section match first: an article pinned to another section must
  // never leak into this feed even if a pick or query names it.
  const payload = await verifyStoredRow(executor, row, "FEED");
  if (!payload || payload.section !== sectionKey) return null;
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
