import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { CmsDatabase } from "@ibb/db";
import {
  PUBLIC_PAYLOAD_VERSION,
  type ArticleType,
  type CanonicalDoc,
  type PublicPayloadMedia,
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
  content: CanonicalDoc;
  articleType: ArticleType;
  riskFlags: string[];
  embargoAt: string | null;
  publishedAt: string;
  media: PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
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
  payload: unknown;
  payload_digest: string | null;
  payload_policy_version: string | null;
  payload_canonical: string | null;
  published_at: Date | string;
  withdrawn_at: Date | string | null;
}

interface PublishedVariantRow {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    const text = readText(entry);
    if (text === null) return null;
    out.push(text);
  }
  return out;
}

function readMedia(value: unknown): PublicPayloadMedia[] | null {
  if (!Array.isArray(value)) return null;
  const out: PublicPayloadMedia[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const asset = readText(entry.asset);
    const version = entry.version;
    const variant = readText(entry.variant);
    const checksum = readText(entry.checksum);
    const license = readText(entry.license);
    const credit = readText(entry.credit);
    const alt = readText(entry.alt);
    if (
      asset === null ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      variant === null ||
      checksum === null ||
      license === null ||
      credit === null ||
      alt === null
    ) {
      return null;
    }
    out.push({ asset, version, variant, checksum, license, credit, alt });
  }
  return out;
}

function readTerms(
  value: unknown,
  withPrimary: boolean,
): Array<{ term: string; slug: string; primary: boolean }> | null;
function readTerms(
  value: unknown,
  withPrimary: false,
): Array<{ term: string; slug: string }> | null;
function readTerms(
  value: unknown,
  withPrimary: boolean,
): Array<{ term: string; slug: string; primary?: boolean }> | null {
  if (!Array.isArray(value)) return null;
  const out: Array<{ term: string; slug: string; primary?: boolean }> = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const term = readText(entry.term);
    const slug = readText(entry.slug);
    if (term === null || slug === null) return null;
    if (withPrimary) {
      if (typeof entry.primary !== "boolean") return null;
      out.push({ term, slug, primary: entry.primary });
      continue;
    }
    out.push({ term, slug });
  }
  return out;
}

function readTaxonomy(value: unknown): PublicPayloadTaxonomy | null {
  if (!isRecord(value)) return null;
  const categories = readTerms(value.categories, true);
  const regions = readTerms(value.regions, true);
  const tags = readTerms(value.tags, false);
  if (!categories || !regions || !tags) return null;
  return {
    categories: categories.map((entry) => ({
      term: entry.term,
      slug: entry.slug,
      primary: entry.primary ?? false,
    })),
    regions: regions.map((entry) => ({
      term: entry.term,
      slug: entry.slug,
      primary: entry.primary ?? false,
    })),
    tags,
  };
}

/**
 * Defensive parse of the stored canonical payload. A row that no longer holds
 * a `public-payload/1` document is treated as absent (fail closed to 404)
 * rather than served partially — the projection writer owns the shape.
 */
function readCanonicalPayload(value: unknown): {
  article: string;
  revision: string;
  revisionNo: number;
  sealedDigest: string;
  title: string;
  summary: string;
  content: CanonicalDoc;
  articleType: ArticleType;
  riskFlags: string[];
  embargoAt: string | null;
  publishedAt: string | null;
  media: PublicPayloadMedia[];
  taxonomy: PublicPayloadTaxonomy;
  section: string | null;
} | null {
  if (!isRecord(value)) return null;
  if (value.v !== PUBLIC_PAYLOAD_VERSION) return null;
  const article = readText(value.article);
  const revision = readText(value.revision);
  const revisionNo = value.revisionNo;
  const sealedDigest = readText(value.sealedDigest);
  const title = readText(value.title);
  const summary = readText(value.summary);
  const content = value.content;
  const articleType = readText(value.articleType);
  const riskFlags = readStringArray(value.riskFlags);
  const embargoAt = value.embargoAt === null ? null : readText(value.embargoAt);
  // Transport timestamp lives on the row, not in the digest input; older
  // payloads may still carry it. Absence is fine — the caller falls back
  // to the row timestamp.
  const publishedAt =
    value.publishedAt === undefined || value.publishedAt === null
      ? null
      : readText(value.publishedAt);
  const media = readMedia(value.media);
  const taxonomy = readTaxonomy(value.taxonomy);
  const section = value.section === null ? null : readText(value.section);
  if (
    article === null ||
    revision === null ||
    typeof revisionNo !== "number" ||
    !Number.isInteger(revisionNo) ||
    sealedDigest === null ||
    title === null ||
    summary === null ||
    !isRecord(content) ||
    articleType === null ||
    riskFlags === null ||
    (value.embargoAt !== null && embargoAt === null) ||
    media === null ||
    taxonomy === null ||
    (value.section !== null && section === null)
  ) {
    return null;
  }
  return {
    article,
    revision,
    revisionNo,
    sealedDigest,
    title,
    summary,
    content: content as unknown as CanonicalDoc,
    articleType: articleType as ArticleType,
    riskFlags,
    embargoAt,
    publishedAt,
    media,
    taxonomy,
    section,
  };
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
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
    SELECT article_id, revision_id, revision_no, sealed_digest, payload,
           payload_digest, payload_policy_version, payload_canonical,
           published_at, withdrawn_at
      FROM public_read.published_articles
     WHERE article_id = ${articleId}::uuid
  `);
  const row = (result.rows as unknown as PublishedArticleRow[])[0];
  if (!row || row.withdrawn_at !== null) return null;
  const payload = readCanonicalPayload(row.payload);
  if (!payload) return null;
  // The stored binding must still describe this exact article/revision; drift
  // is an integrity failure owned by Lane A/E, never something to serve.
  if (payload.article !== row.article_id) return null;
  if (payload.revision !== row.revision_id) return null;
  if (payload.sealedDigest !== row.sealed_digest) return null;
  // SEC-16 at serve time: the stored canonical bytes must hash to the stored
  // digest. A mismatch means out-of-band tamper — fail closed to 404 and let
  // monitors/integrity jobs raise the incident.
  if (typeof row.payload_canonical !== "string") return null;
  if (
    createHash("sha256").update(row.payload_canonical, "utf8").digest("hex") !==
    row.payload_digest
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
    content: payload.content,
    articleType: payload.articleType,
    riskFlags: payload.riskFlags,
    embargoAt: payload.embargoAt,
    publishedAt: payload.publishedAt ?? iso(row.published_at),
    media: payload.media,
    taxonomy: payload.taxonomy,
    section: payload.section,
  };
}

/**
 * Resolves one servable variant for the public media gateway.
 *
 * Eligibility is entirely server-side: the projection row (`published_media`)
 * must belong to a live, non-withdrawn article AND the underlying
 * `media_variants` row must still be `ready`, belong to the same asset, and
 * carry the exact checksum bound at publish. Any mismatch returns `null` so
 * tampered projection rows can never swap bytes.
 */
export async function resolvePublishedVariant(
  executor: SqlExecutor,
  assetId: string,
  variantId: string,
): Promise<PublishedVariant | null> {
  const result = await executor.execute(sql`
    SELECT pm.variant_checksum,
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
